import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';

import { isOperatorActor, principalIsCompanyScoped, type OperatorPrincipal } from '../domain/operator.js';
import { OPERATOR_AUTHENTICATOR, type OperatorAuthenticator } from '../domain/ports.js';

/** The part of the HTTP request this module reads and writes. */
export interface OperatorRequest {
  headers?: { readonly authorization?: string | string[] };
  operator?: OperatorPrincipal;
}

const UNAUTHENTICATED_BODY = {
  error: { code: 'unauthenticated', message: 'Sign in to the operator console.' },
} as const;

/** Extract a bearer token, accepting the header as a string or a list. */
export function bearerToken(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match === null ? null : match[1];
}

/**
 * Resolve the operator session before any operator route runs.
 *
 * The guard asks the injected authenticator; there is no header, query or body shortcut
 * and no fallback principal, so an unbound or unavailable authenticator fails closed.
 */
@Injectable()
export class OperatorSessionGuard implements CanActivate {
  constructor(
    @Inject(OPERATOR_AUTHENTICATOR) private readonly authenticator: OperatorAuthenticator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<OperatorRequest>();
    const token = bearerToken(request.headers?.authorization);
    if (token === null) throw new UnauthorizedException(UNAUTHENTICATED_BODY);

    let principal: OperatorPrincipal | null;
    try {
      principal = await this.authenticator.authenticate(token);
    } catch {
      throw new ServiceUnavailableException({
        error: {
          code: 'upstream_unavailable',
          message: 'The operator session could not be verified. Try again.',
        },
      });
    }
    if (principal === null || !isOperatorActor(principal.actor)) {
      throw new UnauthorizedException(UNAUTHENTICATED_BODY);
    }
    if (!principalIsCompanyScoped(principal)) {
      throw new ForbiddenException({
        error: {
          code: 'forbidden',
          message: 'The operator session is not scoped to this company.',
        },
      });
    }
    request.operator = principal;
    return true;
  }
}

/** The authenticated operator for this request. */
export const Operator = createParamDecorator(
  (_data: unknown, context: ExecutionContext): OperatorPrincipal => {
    const request = context.switchToHttp().getRequest<OperatorRequest>();
    if (request.operator === undefined) throw new UnauthorizedException(UNAUTHENTICATED_BODY);
    return request.operator;
  },
);
