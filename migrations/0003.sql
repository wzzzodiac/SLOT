-- A NULL date excludes records created by earlier Worker versions.
ALTER TABLE requests ADD COLUMN purge_after INTEGER;
ALTER TABLE invitations ADD COLUMN purge_after INTEGER;
CREATE INDEX request_purge ON requests(purge_after);
CREATE INDEX invitation_purge ON invitations(purge_after);
