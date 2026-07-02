import { Type } from '@angular/core';

import {
  DashboardSectionDefinition,
  DashboardWidgetDefinition,
  ModuleCapabilityDefinition,
} from './types';

export interface BackendModulePackage {
  id: string;
  label: string;
  path: string;
  summary: string;
  accent: string;
  family: 'platform' | 'task';
}

export interface BackendModuleQuickAction {
  id: string;
  label: string;
  icon: string;
  route: string;
  color: string;
  order: number;
}

export interface BackendModuleSidebar {
  label: string;
  icon: string;
  order: number;
  primary: boolean;
  family: boolean;
}

export interface BackendModuleFrontend {
  entry_id: string;
  path: string;
  route: string;
  aliases: string[];
  sidebar: BackendModuleSidebar;
  accent: string;
  category: string;
  summary: string;
  package_id: string;
  priority: 'P0' | 'P1' | 'P2';
  quick_actions: BackendModuleQuickAction[];
}

export interface BackendModuleRegistryEntry {
  id: string;
  name: string;
  runtime: string;
  needs_setup: boolean;
  frontend: BackendModuleFrontend;
}

export interface BackendModuleRegistryResponse {
  packages: BackendModulePackage[];
  modules: BackendModuleRegistryEntry[];
}

export interface FrontendModuleManifest {
  moduleId: string;
  loadComponent: () => Promise<Type<unknown>>;
  dashboardWidgets?: DashboardWidgetDefinition[];
  dashboardSections?: DashboardSectionDefinition[];
  capabilities?: ModuleCapabilityDefinition[];
}

export interface RuntimeModuleDefinition extends BackendModuleRegistryEntry {
  package: BackendModulePackage | null;
  manifest: FrontendModuleManifest | null;
}
