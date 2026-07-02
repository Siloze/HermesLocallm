import { Routes } from '@angular/router';
import { authGuard, guestGuard } from './core/guards/auth.guard';
import { adminGuard } from './core/guards/admin.guard';
import { LoginComponent } from './components/auth/login/login.component';
import { RegisterComponent } from './components/auth/register/register.component';
import { DashboardComponent } from '@hermes-modules/dashboard';
import { SettingsPageComponent } from './components/settings-page/settings-page.component';
import { AdminPanelComponent } from './components/admin/admin-panel.component';
import { GatewayStartupComponent } from './components/gateway-startup/gateway-startup.component';
import { ModuleHubPageComponent } from './components/module-hub/module-hub-page.component';
import { DynamicModuleHostComponent } from './core/module-host/dynamic-module-host.component';

export const routes: Routes = [
  {
    path: 'login',
    component: LoginComponent,
    canActivate: [guestGuard]
  },
  {
    path: 'register',
    component: RegisterComponent,
    canActivate: [guestGuard]
  },
  {
    path: 'dashboard',
    component: DashboardComponent,
    canActivate: [authGuard]
  },
  {
    path: 'gateway-starting',
    component: GatewayStartupComponent,
    canActivate: [authGuard],
  },
  {
    path: 'settings',
    component: SettingsPageComponent,
    canActivate: [authGuard]
  },
  {
    path: 'admin',
    component: AdminPanelComponent,
    canActivate: [adminGuard]
  },
  {
    path: 'modules',
    component: ModuleHubPageComponent,
    canActivate: [authGuard],
  },
  {
    path: 'modules/:packagePath',
    component: ModuleHubPageComponent,
    canActivate: [authGuard],
  },
  {
    path: ':modulePath',
    component: DynamicModuleHostComponent,
    canActivate: [authGuard],
  },
  {
    path: '',
    redirectTo: '/dashboard',
    pathMatch: 'full'
  }
];
