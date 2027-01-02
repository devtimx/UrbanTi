-- UrbanTi by DevTiMx - dedicated PowerSync bucket storage database.
-- Kept separate from the operational `urbanti` database so bucket state never
-- shares tables, roles or backups with financial/operational data.
CREATE DATABASE urbanti_storage OWNER urbanti;
