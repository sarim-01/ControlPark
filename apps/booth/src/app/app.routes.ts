import { inject } from '@angular/core';
import { Router, type CanActivateFn, type Routes } from '@angular/router';
import { AuthService } from './core/auth';

/**
 * Keeps a signed-out operator off the working screens. This is navigation hygiene, not security:
 * the site server re-checks the token and the role on every single command, so bypassing this guard
 * gets an attacker a rendered screen whose every button returns 403.
 */
const signedIn: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  return auth.signedIn() ? true : router.createUrlTree(['/login']);
};

const signedOut: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  return auth.signedIn() ? router.createUrlTree(['/entry']) : true;
};

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'entry' },
  {
    path: 'login',
    canActivate: [signedOut],
    loadComponent: () => import('./screens/login/login').then((m) => m.LoginScreen),
  },
  {
    path: 'entry',
    canActivate: [signedIn],
    loadComponent: () => import('./screens/entry/entry').then((m) => m.EntryScreen),
  },
  {
    path: 'exit',
    canActivate: [signedIn],
    loadComponent: () => import('./screens/exit/exit').then((m) => m.ExitScreen),
  },
  {
    path: 'shift',
    canActivate: [signedIn],
    loadComponent: () => import('./screens/shift/shift').then((m) => m.ShiftScreen),
  },
  {
    path: 'health',
    canActivate: [signedIn],
    loadComponent: () => import('./screens/health/health').then((m) => m.HealthScreen),
  },
  // A kiosk cannot show a 404. Anything unrecognised goes to the screen the attendant needs most.
  { path: '**', redirectTo: 'entry' },
];
