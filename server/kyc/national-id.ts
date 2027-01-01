import { createHmac } from 'node:crypto';
import type { Database, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, conflict, notFound } from '../services/errors.js';
import { env } from '../config/env.js';
import { uuid } from '../services/ids.js';
import { notifyAdminEmail } from '../services/admin-alert.js';
import type { Mailer } from '../services/mailer.js';

export type NationalIdMime = 'image/jpeg' | 'image/png' | 'image/webp';
const MAX_IMAGE_BYTES = 1_200_000;

export function normalizeNationalId(raw: string): string {
  const normalized = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (normalized.length < 6 || normalized.length > 80) throw badRequest('Enter a valid National ID number.');
  return normalized;
}

export function hashNationalId(raw: string, secret = env.idHashSecret): string {
  if (!secret || secret.length < 32) throw new Error('ID_HASH_SECRET must contain at least 32 characters');
  return createHmac('sha256', secret).update(normalizeNationalId(raw), 'utf8').digest('hex');
}

function detectMime(bytes: Buffer): NationalIdMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export class NationalIdService {
  constructor(private readonly db: Database, private readonly log: AppLogger, private readonly mailer?: Mailer) {}

  async submit(userId: string, base64: string, claimedMime: string): Promise<{ id: string; status: 'pending' }> {
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw badRequest('Choose an ID photo no larger than 1.2 MB.');
    const mime = detectMime(bytes);
    if (!mime || mime !== claimedMime) throw badRequest('Choose a valid JPG, PNG or WebP photo.');
    const id = uuid();
    await this.db.transaction(async (tx) => {
      await tx.query(`UPDATE users SET id_verification_status='pending', id_rejection_reason=NULL WHERE id=$1`, [userId]);
      await tx.query(`INSERT INTO id_verification_submissions (id,user_id,image_data,mime_type) VALUES ($1,$2,$3,$4)`, [id,userId,bytes,mime]);
      await audit(tx,'national_id.submitted','id_verification',id,{mimeType:mime,bytes:bytes.length},{type:'user',id:userId});
      await notify(tx,userId,{type:'id_verification',title:'ID check submitted',body:'Your photo is waiting for a secure review. Free games never need an ID.',link:'/settings'});
    });
    this.log.info({ userId, submissionId: id }, 'National ID image submitted');
    if (this.mailer) {
      void this.db.query<Row>('SELECT username,created_at FROM users WHERE id=$1',[userId]).then((user) => {
        const row = user.rows[0];
        if (row) notifyAdminEmail(this.mailer!,this.log,'New National ID verification submission',[
          `Player: ${String(row.username)}`,
          `Account age: ${Math.max(0,Math.floor((Date.now()-new Date(String(row.created_at)).getTime())/3_600_000))} hours`,
        ],'/admin/id-verifications');
      }).catch((error: unknown) => this.log.warn({ err:error instanceof Error?error.message:'unknown error' },'could not prepare ID review alert'));
    }
    return { id, status: 'pending' };
  }

  async queue(): Promise<Array<{ id: string; username: string; accountAgeHours: number; createdAt: string }>> {
    const result = await this.db.query<Row>(`SELECT s.id,u.username,s.created_at,
      EXTRACT(EPOCH FROM (now()-u.created_at))/3600 AS account_age_hours
      FROM id_verification_submissions s JOIN users u ON u.id=s.user_id
      WHERE s.status='pending' AND s.image_data IS NOT NULL ORDER BY s.created_at ASC LIMIT 100`);
    return result.rows.map((row) => ({ id:String(row.id), username:String(row.username), accountAgeHours:Number(row.account_age_hours), createdAt:new Date(String(row.created_at)).toISOString() }));
  }

  async image(submissionId: string): Promise<{ bytes: Buffer; mime: NationalIdMime }> {
    const result = await this.db.query<Row>(`SELECT image_data,mime_type FROM id_verification_submissions WHERE id=$1 AND status='pending'`, [submissionId]);
    const row = result.rows[0];
    if (!row?.image_data) throw notFound('That ID photo is no longer available.');
    return { bytes: Buffer.from(row.image_data as Buffer), mime: String(row.mime_type) as NationalIdMime };
  }

  async approve(submissionId: string, actorId: string, rawId: string): Promise<void> {
    const hash = hashNationalId(rawId);
    try {
      await this.db.transaction(async (tx) => {
        const locked = await tx.query<Row>(`SELECT user_id,status FROM id_verification_submissions WHERE id=$1 FOR UPDATE`, [submissionId]);
        if (!locked.rows[0]) throw notFound('ID check not found.');
        if (locked.rows[0].status !== 'pending') throw conflict('This ID check has already been reviewed.');
        const userId = String(locked.rows[0].user_id);
        await tx.query(`UPDATE users SET id_verification_status='verified',id_number_hash=$2,id_verified_at=now(),id_rejection_reason=NULL WHERE id=$1`, [userId,hash]);
        await tx.query(`UPDATE id_verification_submissions SET status='approved',reviewed_by=$2,reviewed_at=now(),image_data=NULL,image_deleted_at=now() WHERE id=$1`, [submissionId,actorId]);
        await audit(tx,'national_id.approved','id_verification',submissionId,{imageDeleted:true},{type:'admin',id:actorId});
        await notify(tx,userId,{type:'id_verification',title:'ID verified',body:'Your one-time ID check is complete. You can now join eligible money tournaments.',link:'/settings'});
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw conflict('This National ID is already linked to another verified account.');
      throw error;
    }
  }

  async reject(submissionId: string, actorId: string, reason: string): Promise<void> {
    const cleanReason = reason.trim().slice(0, 500);
    if (cleanReason.length < 8) throw badRequest('Please explain why this photo could not be approved.');
    await this.db.transaction(async (tx) => {
      const locked = await tx.query<Row>(`SELECT user_id,status FROM id_verification_submissions WHERE id=$1 FOR UPDATE`, [submissionId]);
      if (!locked.rows[0]) throw notFound('ID check not found.');
      if (locked.rows[0].status !== 'pending') throw conflict('This ID check has already been reviewed.');
      const userId = String(locked.rows[0].user_id);
      await tx.query(`UPDATE users SET id_verification_status='rejected',id_rejection_reason=$2 WHERE id=$1`, [userId,cleanReason]);
      await tx.query(`UPDATE id_verification_submissions SET status='rejected',reviewed_by=$2,reviewed_at=now(),image_data=NULL,image_deleted_at=now() WHERE id=$1`, [submissionId,actorId]);
      await audit(tx,'national_id.rejected','id_verification',submissionId,{reason:cleanReason,imageDeleted:true},{type:'admin',id:actorId});
      await notify(tx,userId,{type:'id_verification',title:'ID photo needs another look',body:cleanReason,link:'/settings'});
    });
  }
}
