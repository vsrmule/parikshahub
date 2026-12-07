-- One database per service: no service can read another's tables.
CREATE DATABASE registration;
CREATE DATABASE allocation;
CREATE DATABASE scanning;
CREATE DATABASE scoring;
CREATE DATABASE results;
CREATE DATABASE notification;
CREATE DATABASE audit;
