import { Request, Response, NextFunction } from 'express';
import { getElpisConfig, type ElpisConfig } from '../elpisId';
import { verifyServiceToken } from './elpisServiceToken';

// Guard for the /integration endpoints: an ELPIS ID `client_credentials` token
// (scope=client). `clients` narrows which callers are let in; when it returns
// null the route is open to any valid service token.
export function requireServiceToken(clients?: (cfg: ElpisConfig) => string[] | null) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const cfg = getElpisConfig();
    if (!cfg) return res.status(404).json({ error: 'Not found' });

    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      return res.status(401).json({ error: 'Missing bearer service token' });
    }
    try {
      const claims = await verifyServiceToken(token);
      const allowed = clients?.(cfg) ?? null;
      if (allowed && (typeof claims.sub !== 'string' || !allowed.includes(claims.sub))) {
        return res.status(403).json({ error: 'Calling client is not allowed' });
      }
      return next();
    } catch (e) {
      req.log?.warn(
        { err: (e as Error).message },
        'integration: service token verification failed',
      );
      return res.status(401).json({ error: 'Invalid service token' });
    }
  };
}

// Account provisioning. An empty allowlist keeps the historical behaviour: any
// valid service token is accepted.
export const provisioningClients = (cfg: ElpisConfig) =>
  cfg.allowedClients.length > 0 ? cfg.allowedClients : null;

// Acting as a student. Separate from the list above, which can also create staff
// accounts, and closed unless configured.
export const studentClients = (cfg: ElpisConfig) => cfg.studentClients;
