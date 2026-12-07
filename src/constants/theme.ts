export const colors = {
  bg: '#F8FAFC',
  surface: '#FFFFFF',
  surfaceAlt: '#EBF3EF',
  border: '#E2E8F0',
  text: '#1E293B',
  textMuted: '#64748B',
  primary: '#2E5244',
  primaryDark: '#1E3A2F',
  primarySoft: '#EBF3EF',
  accent: '#C27C2C',
  accentSoft: '#F6E7D3',
  cold: '#2C6E9B',
  coldSoft: '#DCEAF4',
  danger: '#991B1B',
  dangerSoft: '#F7DFDA',
  warning: '#9A6B00',
  warningSoft: '#FBF0CF',
  white: '#FFFFFF',
  /** Editable weight / price inputs. */
  cream: '#FFFBEB',
  creamBorder: '#FCD34D',
  /** Verified cold-chain and payout badges. */
  verified: '#166534',
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { sm: 8, md: 12, lg: 18, pill: 999 } as const;
export const MAX_WIDTH = 1180;
export const WIDE_BREAKPOINT = 860;
