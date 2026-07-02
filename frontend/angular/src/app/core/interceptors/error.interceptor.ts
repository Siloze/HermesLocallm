import { inject } from '@angular/core';
import { HttpHandlerFn, HttpRequest } from '@angular/common/http';
import { Router } from '@angular/router';
import { catchError, Observable, throwError } from 'rxjs';
import { SUPPRESS_GLOBAL_ERROR } from '../../components/error-alert/error-context';
import { ErrorService } from '../../components/error-alert/error.service';
import { AuthService } from '@platform-services/auth-service/auth.service';

export function errorInterceptor(req: HttpRequest<any>, next: HttpHandlerFn): Observable<any> {
  const errorService = inject(ErrorService);
  const authService = inject(AuthService);
  const router = inject(Router);
  return next(req).pipe(
    catchError((error) => {
      if (error?.status === 401) {
        authService.clearAuthData();
        router.navigate(['/login']);
      }
      if (!req.context.get(SUPPRESS_GLOBAL_ERROR)) {
        const status = Number(error?.status || 0);
        const detail =
          (typeof error?.error?.detail === 'string' && error.error.detail.trim()) ||
          (typeof error?.error?.message === 'string' && error.error.message.trim()) ||
          (typeof error?.message === 'string' && error.message.trim()) ||
          'Une erreur est survenue.';
        const message =
          status === 403
            ? `Accès refusé. ${detail}`
            : status === 401
              ? 'Session expirée. Merci de vous reconnecter.'
              : detail;
        errorService.showError(status, message);
      }
      return throwError(() => error);
    })
  );
}
