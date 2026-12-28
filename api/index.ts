import handleVercelRequest from '../server/services/vercel-handler.js';

/**
 * The only Vercel Function in the deployment. `vercel.json` rewrites every
 * `/api/*` request onto this file today. After the Render cut-over it is kept
 * deliberately and answers only `/api/auth/*` and `/api/admin/email/*`: it is
 * the mail edge, because Render cannot deliver verification or reset email.
 *
 * Why one plain function and not `api/[...path].ts`: outside a Next.js project
 * Vercel compiles a bracketed dynamic API filename into a single-segment route
 * (`^/api/([^/]+)$`), so `/api/wallet/transactions`, `/api/puzzles/next` and
 * `/api/competitions/quote` never reached the application and production
 * answered with Vercel's own 404 NOT_FOUND. A rewrite is applied to every depth
 * and does not change the path the function receives, so Express keeps routing
 * on the original `/api/...` URL.
 */
export default handleVercelRequest;
