/**
 * The session user's Gmail, read live (the Mails page).
 *
 *   GET /api/mailbox/threads                                       one page of the inbox
 *   GET /api/mailbox/threads/:threadId                             one thread with its text
 *   GET /api/mailbox/messages/:messageId/attachments/:partId       one attached file
 *   GET /api/mailbox/sent-files                                    files the user sent before
 *   POST /api/mailbox/threads/:threadId/replies                    send a reply into the thread
 *
 * No email text is stored, cached or logged: it goes only to the signed-in user, and the text and
 * files of a reply go only to Gmail. Opening a job conversation's thread notes the user's own
 * replies in it, IDs and sent time only, as the sync does (`threadReplies.ts`).
 */
import express, { NextFunction, Request, Response, Router } from 'express';
import {
  AttachmentQuerySchema,
  MailboxQuerySchema,
  MailIdSchema,
  MailPartIdSchema,
  SendMailReplyRequestSchema,
} from '../contracts/mailbox';
import { requireAuth } from '../middleware/auth';
import { MAIL_REPLY_BODY_LIMIT, listSentFiles, viewableType } from '../services/mailFiles';
import { listMailboxThreads, readMailAttachment } from '../services/mailbox';
import { sendMailReply } from '../services/mailReply';
import { openMailThread } from '../services/threadReplies';

const router = Router();
router.use(requireAuth);

/** Sending a reply: its body may carry files as base64, a third larger than the files. */
const REPLY_PATH = /^\/api\/mailbox\/threads\/[^/]+\/replies\/?$/i;

/**
 * True for the one request that reads its own, larger body here, after sign-in and the request
 * limits; the app's JSON parser skips it. Case-blind, as Express routes are.
 */
export const parsesOwnBody = (req: Request): boolean =>
  req.method === 'POST' && REPLY_PATH.test(req.path);

function handle(action: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json(await action(req));
    } catch (err) {
      next(err);
    }
  };
}

router.get(
  '/threads',
  handle((req) =>
    listMailboxThreads(req.auth!.user.id, MailboxQuerySchema.parse(req.query).pageToken),
  ),
);

router.get(
  '/threads/:threadId',
  handle((req) => openMailThread(req.auth!.user.id, MailIdSchema.parse(req.params.threadId))),
);

router.post(
  '/threads/:threadId/replies',
  express.json({ limit: MAIL_REPLY_BODY_LIMIT }),
  handle((req) =>
    sendMailReply(
      req.auth!.user.id,
      MailIdSchema.parse(req.params.threadId),
      SendMailReplyRequestSchema.parse(req.body),
    ),
  ),
);

router.get(
  '/sent-files',
  handle((req) => listSentFiles(req.auth!.user.id)),
);

router.get(
  '/messages/:messageId/attachments/:partId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { view } = AttachmentQuerySchema.parse(req.query);
      const file = await readMailAttachment(
        req.auth!.user.id,
        MailIdSchema.parse(req.params.messageId),
        MailPartIdSchema.parse(req.params.partId),
      );
      res.attachment(file.filename);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // A file from a sender is always a download, never shown by the browser. Only the user's
      // own PDF or picture may open in a tab (owner, 11 Dec 2026).
      const type = view ? viewableType(file) : null;
      if (type) {
        res.setHeader('Content-Type', type);
        res.setHeader(
          'Content-Disposition',
          String(res.getHeader('Content-Disposition')).replace(/^attachment/, 'inline'),
        );
      } else res.setHeader('Content-Type', 'application/octet-stream');
      res.status(200).send(file.data);
    } catch (err) {
      next(err);
    }
  },
);

export const mailboxRouter = router;
