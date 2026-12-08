// Live-animal rules shared by the server and the app. Pure, no I/O.
import type { AnimalSpecies, AnimalStatus } from './types';

export const CUT_OPTIONS = [
  { value: 'curry_stew_cubes', label: 'Curry / stew cubes' },
  { value: 'bone_in_chops_roasts', label: 'Bone-in chops & roasts' },
  { value: 'whole_primals', label: 'Whole primal cuts' },
  { value: 'ground', label: 'Ground meat' },
] as const;
export type CutStyle = (typeof CUT_OPTIONS)[number]['value'];

export interface CutSheet { cuts: CutStyle[]; keep_offal: boolean; notes?: string | null }

export const SPECIES_EMOJI: Record<AnimalSpecies, string> = { goat: '🐐', lamb: '🐑', sheep: '🐑', cattle: '🐄', pig: '🐖', poultry: '🐓' };
export const SPECIES_LABEL: Record<AnimalSpecies, string> = { goat: 'Goat', lamb: 'Lamb', sheep: 'Sheep', cattle: 'Cattle', pig: 'Pig', poultry: 'Poultry' };
export const ANIMAL_STATUS_LABEL: Record<AnimalStatus, string> = { available: 'Available', reserved: 'Reserved', in_processing: 'In processing', sold: 'Sold' };

/** Statuses a farmer may set by hand. An animal attached to an order only moves through the order flow. */
export const MANUAL_ANIMAL_STATUSES: AnimalStatus[] = ['available', 'reserved', 'in_processing'];

export const FULFILLMENT_LABEL = {
  butcher_delivery: 'Butcher, chill & deliver to my door',
  live_pickup: 'Live animal pickup (livestock hauler)',
} as const;

/**
 * The ownership record taken before slaughter. Under the USDA custom-exempt rules the animal must be
 * owned by the person it is processed for, so the buyer's name, address and the ear tags are fixed
 * at checkout, before the farm starts processing.
 */
export function billOfSaleStatement(p: { buyer_name: string; buyer_address: string; farm_name: string; ear_tags: string[]; fulfillment: keyof typeof FULFILLMENT_LABEL }) {
  const tags = p.ear_tags.map((t) => `#${t}`).join(', ');
  return p.fulfillment === 'butcher_delivery'
    ? `${p.buyer_name} of ${p.buyer_address} buys live animal ${tags} from ${p.farm_name} and takes ownership before slaughter. The animal is processed for the owner's own use and is not for resale.`
    : `${p.buyer_name} of ${p.buyer_address} buys live animal ${tags} from ${p.farm_name}, to be hauled live to the buyer.`;
}

export function animalTitle(a: { ear_tag: string; breed: string; sex: string | null }) {
  return `#${a.ear_tag} ${a.breed}${a.sex ? ` ${a.sex}` : ''}`;
}

export function ageLabel(months: number | null) {
  if (months == null) return null;
  if (months < 12) return `${months} mo`;
  const y = Math.floor(months / 12), m = months % 12;
  return m ? `${y} yr ${m} mo` : `${y} yr`;
}
