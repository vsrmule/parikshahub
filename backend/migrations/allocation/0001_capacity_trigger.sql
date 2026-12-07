-- Invariant 2 enforced by the database itself, not only by the allocator:
-- an active seat must exist in an active centre (1..capacity). Together with the
-- partial unique index one_candidate_per_seat, no centre/shift can ever hold
-- more active candidates than it has seats, whatever code path writes the row.
CREATE OR REPLACE FUNCTION check_seat_capacity() RETURNS trigger AS $$
DECLARE cap integer; st text;
BEGIN
  IF NEW.status <> 'active' THEN RETURN NEW; END IF;
  SELECT capacity, status INTO cap, st FROM centres WHERE id = NEW.centre_id;
  IF st <> 'active' THEN
    RAISE EXCEPTION 'centre % is not active', NEW.centre_id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.seat_no < 1 OR NEW.seat_no > cap THEN
    RAISE EXCEPTION 'seat % outside capacity % at centre %', NEW.seat_no, cap, NEW.centre_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER seat_capacity BEFORE INSERT OR UPDATE ON seat_assignments
  FOR EACH ROW EXECUTE FUNCTION check_seat_capacity();
