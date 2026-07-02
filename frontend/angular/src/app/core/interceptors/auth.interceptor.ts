import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { AuthService } from '@platform-services/auth-service/auth.service';

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const authService = inject(AuthService);
  const token = authService.getToken();

  // `/auth/admin/*` requires bearer auth (admin APIs).
  if (req.url.includes('/auth/admin/')) {
    if (token) {
      return next(req.clone({
        setHeaders: {
          Authorization: `Bearer ${token}`,
        },
      }));
    }
    return next(req);
  }

  // `/auth/*` login/register/validate/logout/me uses token in request body.
  if (req.url.includes('/auth/')) return next(req);

  if (token) {
    return next(req.clone({
      setHeaders: {
        Authorization: `Bearer ${token}`,
      },
    }));
  }

  return next(req);
};
