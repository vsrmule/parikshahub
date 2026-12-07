import amqp from 'amqplib';
import type { Bus, SubscribeSpec } from './bus.js';
import { RETRY_DELAYS } from './bus.js';
import type { Envelope } from './events.js';
import { jobQueueSpec } from './queues.js';
import { withTrace } from './trace.js';
import { log } from './log.js';

const EXCHANGE = 'ph.events';

/**
 * RabbitMQ binding.
 *  - Events: durable topic exchange `ph.events`; each consumer group owns a
 *    durable queue bound with routing patterns (fan-out by design).
 *  - Jobs: durable work queues, some with x-max-priority so urgent work (a
 *    reissued admit card) overtakes a bulk run.
 *  - Retries: `<q>.retry.<n>` queues with a fixed TTL dead-letter back into
 *    `<q>` (1s, 10s, 60s, 10min). Fixed TTL per tier avoids head-of-line blocking.
 *  - Poison messages: after maxAttempts they go to `<q>.dlq` and an alert is logged.
 *  - Publisher confirms on every publish; manual ack after the handler commits.
 *  - On connection loss the process exits; the orchestrator restarts it
 *    (crash-only: unacked messages are redelivered, handlers are idempotent).
 */
export class RabbitBus implements Bus {
  private conn!: amqp.ChannelModel;
  private ch!: amqp.ConfirmChannel;
  private declared = new Set<string>();
  onDeadLetter?: (queue: string, env: Envelope, err: unknown) => Promise<void>;

  static async connect(url: string): Promise<RabbitBus> {
    const b = new RabbitBus();
    for (let i = 0; ; i++) {
      try {
        b.conn = await amqp.connect(url);
        break;
      } catch (e) {
        if (i > 60) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    b.conn.on('close', () => { log.fatal('broker connection closed; exiting for restart'); process.exit(1); });
    b.conn.on('error', (e) => log.error({ err: e }, 'broker error'));
    b.ch = await b.conn.createConfirmChannel();
    await b.ch.assertExchange(EXCHANGE, 'topic', { durable: true });
    return b;
  }

  private async ensureQueue(queue: string, maxPriority = 0) {
    if (this.declared.has(queue)) return;
    const args: Record<string, unknown> = {};
    if (maxPriority > 0) args['x-max-priority'] = maxPriority;
    await this.ch.assertQueue(queue, { durable: true, arguments: args });
    for (let i = 0; i < RETRY_DELAYS.length; i++) {
      await this.ch.assertQueue(`${queue}.retry.${i}`, {
        durable: true,
        arguments: { 'x-message-ttl': RETRY_DELAYS[i], 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
      });
    }
    await this.ch.assertQueue(`${queue}.dlq`, { durable: true });
    this.declared.add(queue);
  }

  private props(env: Envelope, extra: amqp.Options.Publish = {}): amqp.Options.Publish {
    return { persistent: true, messageId: env.id, type: env.type, contentType: 'application/json', headers: { 'x-trace-id': env.traceId, ...(extra.headers ?? {}) }, ...extra };
  }

  async publish(env: Envelope) {
    this.ch.publish(EXCHANGE, env.type, Buffer.from(JSON.stringify(env)), this.props(env));
    await this.ch.waitForConfirms();
  }

  async sendJob(queue: string, env: Envelope, opts?: { priority?: number }) {
    await this.ensureQueue(queue, jobQueueSpec(queue)?.maxPriority ?? 0);
    this.ch.sendToQueue(queue, Buffer.from(JSON.stringify(env)), this.props(env, { priority: opts?.priority }));
    await this.ch.waitForConfirms();
  }

  async subscribe(spec: SubscribeSpec) {
    const maxPriority = spec.maxPriority ?? jobQueueSpec(spec.queue)?.maxPriority ?? 0;
    const maxAttempts = spec.maxAttempts ?? jobQueueSpec(spec.queue)?.maxAttempts ?? 5;
    await this.ensureQueue(spec.queue, maxPriority);
    for (const p of spec.patterns) await this.ch.bindQueue(spec.queue, EXCHANGE, p);
    const consumer = await this.conn.createConfirmChannel();
    await consumer.prefetch(spec.prefetch ?? 10);
    await consumer.consume(spec.queue, async (msg) => {
      if (!msg) return;
      let env: Envelope;
      try {
        env = JSON.parse(msg.content.toString());
      } catch (e) {
        log.error({ queue: spec.queue }, 'unparseable message parked on DLQ');
        consumer.sendToQueue(`${spec.queue}.dlq`, msg.content, { persistent: true });
        await consumer.waitForConfirms();
        consumer.ack(msg);
        return;
      }
      await withTrace(env.traceId, async () => {
        try {
          await spec.handler(env);
          consumer.ack(msg);
        } catch (err) {
          const attempt = ((msg.properties.headers?.['x-attempt'] as number) ?? 0) + 1;
          const headers = { ...msg.properties.headers, 'x-attempt': attempt, 'x-last-error': String((err as Error)?.message ?? err).slice(0, 500) };
          if (attempt >= maxAttempts) {
            log.error({ err, queue: spec.queue, eventId: env.id, type: env.type }, 'message dead-lettered');
            consumer.sendToQueue(`${spec.queue}.dlq`, msg.content, { ...msg.properties, headers, persistent: true });
            await consumer.waitForConfirms();
            await this.onDeadLetter?.(spec.queue, env, err).catch(() => {});
          } else {
            const tier = Math.min(attempt - 1, RETRY_DELAYS.length - 1);
            log.warn({ err: (err as Error)?.message, queue: spec.queue, attempt, retryInMs: RETRY_DELAYS[tier] }, 'handler failed; retrying');
            consumer.sendToQueue(`${spec.queue}.retry.${tier}`, msg.content, { ...msg.properties, headers, persistent: true });
            await consumer.waitForConfirms();
          }
          consumer.ack(msg);
        }
      });
    }, { noAck: false });
  }

  async queueDepth(queue: string): Promise<number> {
    const r = await this.ch.checkQueue(queue);
    return r.messageCount;
  }

  async close() {
    this.conn.removeAllListeners('close');
    await this.conn.close();
  }
}
