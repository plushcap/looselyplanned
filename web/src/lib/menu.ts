import { menuOrder, type Area, type MenuPage } from '@lp/shared';
import {
  Boxes,
  Calendar,
  Car,
  Dumbbell,
  FileText,
  Hammer,
  HeartPulse,
  House,
  Layers,
  Map as MapIcon,
  Receipt,
  Settings,
  SquareCheck,
  User,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { SignedIn } from './api.ts';

interface Page {
  to: string;
  name: string;
  icon: LucideIcon;
  /** Shown to whoever can see any of these, or to everyone. */
  areas?: Area[];
}
export interface MenuItem extends Page {
  id: MenuPage;
}
/** What each page of the menu is. Their usual order is `MENU`, in shared. */
const PAGES: Record<MenuPage, Page> = {
  home: { to: '/', name: 'Home', icon: House },
  calendar: { to: '/calendar', name: 'Calendar', icon: Calendar },
  tasks: { to: '/tasks', name: 'Tasks', icon: SquareCheck, areas: ['tasks'] },
  projects: { to: '/projects', name: 'Projects', icon: Layers, areas: ['projects'] },
  trips: { to: '/trips', name: 'Trips', icon: MapIcon, areas: ['trips'] },
  purchases: { to: '/purchases', name: 'Purchases', icon: Receipt, areas: ['purchases'] },
  autos: { to: '/autos', name: 'Autos', icon: Car, areas: ['autos'] },
  stuff: { to: '/stuff', name: 'Stuff', icon: Boxes, areas: ['stuff'] },
  house: { to: '/house', name: 'House', icon: Hammer, areas: ['stuff'] },
  contacts: { to: '/contacts', name: 'Contacts', icon: Users, areas: ['shared_contacts'] },
  documents: { to: '/documents', name: 'Documents', icon: FileText, areas: ['documents'] },
  family: { to: '/family', name: 'Family', icon: User, areas: ['family'] },
  health: { to: '/healthcare', name: 'Healthcare', icon: HeartPulse, areas: ['health'] },
  fitness: { to: '/fitness', name: 'Fitness', icon: Dumbbell, areas: ['health'] },
  settings: { to: '/settings', name: 'Settings', icon: Settings },
};
/** The pages this person can open, in their order, or in one they are trying out. */
export const menuFor = (me: SignedIn, order: readonly string[] = me.member.menuOrder): MenuItem[] =>
  menuOrder(order)
    .map((id) => ({ id, ...PAGES[id] }))
    .filter((p) => !p.areas || p.areas.some((a) => me.access[a] !== 'none'));
