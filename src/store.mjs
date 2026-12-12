import { HttpError } from './core.mjs';

// The Worker sets deadlines only for new records. NULL keeps legacy rows untouched.
export async function purgeExpired(db,now=Date.now()) {
  // D1 executes a batch as one transaction. Remove child rows before their parents.
  await db.batch([
    db.prepare(`DELETE FROM outbox WHERE request_id IN
      (SELECT id FROM requests WHERE purge_after<=?)`).bind(now),
    db.prepare('DELETE FROM requests WHERE purge_after<=?').bind(now),
    db.prepare(`DELETE FROM invitations WHERE purge_after<=?
      AND NOT EXISTS (SELECT 1 FROM requests WHERE code_hash=invitations.hash)`).bind(now),
    // Keep the hourly issue limit intact. On a used pass, drop the optional
    // label after that hour and keep just the link until the proposal expires.
    db.prepare(`UPDATE invitations SET label='',purge_after=(
        SELECT purge_after FROM requests WHERE code_hash=invitations.hash
      ) WHERE purge_after<=?`).bind(now)
  ]);
}

export async function consume(db, {id, hash, digest, proposal, now, limit = 20}) {
  const day = Math.floor(now/86400000)*86400000;
  if(!Number.isSafeInteger(proposal.end))throw new TypeError('Missing proposal end time.');
  const purgeAfter=proposal.end+30*86400000;
  // A single INSERT plus transactional triggers is the entire acceptance boundary.
  // UNIQUE(code_hash) also protects it independently from the invitation flag.
  await db.prepare(`INSERT INTO requests(id,code_hash,digest,payload,created_at,purge_after)
    SELECT ?,hash,?,?,?,? FROM invitations
    WHERE hash=? AND used_request_id IS NULL AND revoked_at IS NULL AND expires_at>?
    AND (SELECT count(*) FROM requests WHERE created_at>=?)<?
    ON CONFLICT DO NOTHING`).bind(id,digest,JSON.stringify(proposal),now,purgeAfter,hash,now,day,limit).run();
  const row = await db.prepare('SELECT id,code_hash,digest FROM requests WHERE id=?').bind(id).first();
  if(row?.code_hash === hash && row?.digest === digest) return {id,accepted:true};
  if(row) throw new HttpError(409,'This retry changed. Refresh before sending a different proposal.');
  throw new HttpError(403,'That code is unavailable. Ask for a new one.');
}

export async function claimMail(db, now, lease) {
  // preparing is safe to reclaim: no Gmail POST has started in this state.
  return db.prepare(`UPDATE outbox SET state='preparing',lease=?,lease_until=?,attempts=attempts+1
    WHERE request_id=(SELECT request_id FROM outbox WHERE
      ((state='pending' AND available_at<=?) OR (state='preparing' AND lease_until<?))
      AND EXISTS (SELECT 1 FROM requests WHERE id=outbox.request_id
        AND (purge_after IS NULL OR purge_after>?))
      ORDER BY available_at LIMIT 1)
    RETURNING request_id,attempts`).bind(lease,now+120000,now,now,now).first();
}

export async function markSending(db,id,lease,now=Date.now()) {
  const row = await db.prepare(`UPDATE outbox SET state='sending',lease_until=NULL,sending_at=?
    WHERE request_id=? AND lease=? AND state='preparing'
      AND EXISTS (SELECT 1 FROM requests WHERE id=outbox.request_id
        AND (purge_after IS NULL OR purge_after>?))
    RETURNING request_id`).bind(now,id,lease,now).first();
  return !!row;
}

export async function resumeAfterReconnect(db,now=Date.now()) {
  // Only failures before any Gmail POST are eligible. Ambiguous deliveries stay held.
  return db.prepare("UPDATE outbox SET state='pending',attempts=0,available_at=?,lease=NULL,lease_until=NULL,error=NULL WHERE state='failed' AND error='gmail_reconnect_required' AND sending_at IS NULL").bind(now).run();
}
