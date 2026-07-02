import { Type } from '@angular/core';
import { Routes } from '@angular/router';

export interface ModuleNavItem {
  id: string;
  label: string;
  icon: string;
  route: string;
  badge?: number;
  order?: number;
}

export interface QuickActionDefinition {
  id: string;
  label: string;
  icon: string;
  route?: string;
  action?: string;
  color?: string;
  order?: number;
  moduleId: string;
}

export interface ModuleCapabilityNavigateAction {
  type: 'navigate';
  route: string;
  queryParams?: Record<string, string>;
}

export interface ModuleCapabilityRequestAction {
  type: 'request';
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
}

export type ModuleCapabilityAction = ModuleCapabilityNavigateAction | ModuleCapabilityRequestAction;

export interface ModuleCapabilityDefinition<TPayload = unknown> {
  id: string;
  label: string;
  moduleId: string;
  description?: string;
  buildAction: (payload: TPayload) => ModuleCapabilityAction | null;
}

export interface DashboardWidgetDefinition {
  id: string;
  title: string;
  icon: string;
  size: 'small' | 'medium' | 'large' | 'full';
  order: number;
  component: Type<unknown>;
  moduleId: string;
}

export interface DashboardStatCardDefinition {
  id: string;
  label: string;
  icon: string;
  statKey: string;
  order: number;
  moduleId: string;
  tone: string;
  route?: string;
}

export interface DashboardSectionDefinition {
  id: string;
  order: number;
  component: Type<unknown>;
  moduleId: string;
}

export interface SettingsSectionDefinition {
  id: string;
  title: string;
  order: number;
  moduleId: string;
  route?: string;
  component?: Type<unknown>;
}

export interface ModuleSubmoduleDefinition {
  id: string;
  label: string;
  navItems?: ModuleNavItem[];
  routes?: Routes;
  dashboardSections?: DashboardSectionDefinition[];
  dashboardWidgets?: DashboardWidgetDefinition[];
  settingsSections?: SettingsSectionDefinition[];
  statCards?: DashboardStatCardDefinition[];
  quickActions?: QuickActionDefinition[];
  capabilities?: ModuleCapabilityDefinition[];
}

export interface AppModuleDefinition {
  id: string;
  label: string;
  navItems?: ModuleNavItem[];
  routes?: Routes;
  dashboardSections?: DashboardSectionDefinition[];
  dashboardWidgets?: DashboardWidgetDefinition[];
  settingsSections?: SettingsSectionDefinition[];
  submodules?: ModuleSubmoduleDefinition[];
  statCards?: DashboardStatCardDefinition[];
  quickActions?: QuickActionDefinition[];
  capabilities?: ModuleCapabilityDefinition[];
}
