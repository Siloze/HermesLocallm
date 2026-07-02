import { AppModuleDefinition, DashboardSectionDefinition, DashboardStatCardDefinition, DashboardWidgetDefinition, ModuleCapabilityDefinition, ModuleNavItem, ModuleSubmoduleDefinition, SettingsSectionDefinition, QuickActionDefinition } from './types';
import { Routes } from '@angular/router';

export abstract class AppModuleBase implements AppModuleDefinition {
  abstract id: string;
  abstract label: string;

  navItems: ModuleNavItem[] = [];
  routes: Routes = [];
  dashboardSections: DashboardSectionDefinition[] = [];
  dashboardWidgets: DashboardWidgetDefinition[] = [];
  statCards: DashboardStatCardDefinition[] = [];
  settingsSections: SettingsSectionDefinition[] = [];
  submodules: ModuleSubmoduleDefinition[] = [];
  quickActions: QuickActionDefinition[] = [];
  capabilities: ModuleCapabilityDefinition[] = [];
}
