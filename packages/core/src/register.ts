// A register narrows a scope. An absent or empty restriction leaves that scope unchanged.
import { z } from 'zod';

export const REGISTERS = ['r1-reflection', 'r2-builder', 'r3-discovery', 'r4-practitioner', 'r5-essay', 'r6-official'] as const;
export const registerSchema = z.enum(REGISTERS);
export const registerField = z.union([registerSchema, z.array(registerSchema), z.literal('')]).nullish();
export type RegisterField = z.output<typeof registerField>;

function registerList(value: RegisterField): readonly string[] {
  return !value ? [] : typeof value === 'string' ? [value] : value;
}

export function registerKey(value: RegisterField): string {
  return [...new Set(registerList(value))].sort().join(',');
}

export function appliesToRegister(value: RegisterField, requested?: string): boolean {
  const list = registerList(value);
  return !requested || !list.length || list.includes(requested);
}

export function registerLabel(value: RegisterField): string {
  const list = registerList(value);
  return list.length ? `・register: ${list.join(', ')}` : '';
}
