// Live-animal pieces shared by the customer storefront, checkout, farmer portal and order screens.
import { Image } from 'expo-image';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { colors, radius, space } from '@/constants/theme';
import { ANIMAL_STATUS_LABEL, CUT_OPTIONS, FULFILLMENT_LABEL, SPECIES_EMOJI, ageLabel, type CutSheet, type CutStyle } from '@/domain/livestock';
import { LIVESTOCK, PRICING, processingFeeCents, type LivestockFulfillment } from '@/domain/pricing';
import type { InventoryItem, LiveAnimal } from '@/domain/types';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { Badge, Button, Card, Chip, Field, H3, MoneyRow, Notice, P, Row, Sheet } from './ui';

export function AnimalPhoto({ animal, size = 120 }: { animal: LiveAnimal; size?: number }) {
  if (animal.photo_upload_id) {
    return <Image source={{ uri: api.fileUrl(animal.photo_upload_id) }} style={{ width: '100%', height: size, borderRadius: radius.md, backgroundColor: colors.surfaceAlt }} contentFit="cover" accessibilityLabel={`Photo of #${animal.ear_tag}`} />;
  }
  return (
    <View style={{ height: size, borderRadius: radius.md, backgroundColor: colors.surfaceAlt, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ fontSize: size * 0.45 }}>{SPECIES_EMOJI[animal.species]}</Text>
    </View>
  );
}

export function animalPriceLabel(i: InventoryItem) {
  const a = i.animal!;
  return a.price_basis === 'per_lb_live' && a.price_per_lb_live_cents
    ? `${money(a.price_per_lb_live_cents)} / lb live weight · ${money(i.unit_price_cents)}`
    : `${money(i.unit_price_cents)} / head`;
}

/** "Pick your animal" card: tag, breed, age, live weight, dressed yield, price and the select button. */
export function AnimalCard({ item, selected, onSelect }: { item: InventoryItem; selected: boolean; onSelect: () => void }) {
  const a = item.animal!;
  const age = ageLabel(a.age_months);
  return (
    <Card style={selected ? { borderColor: colors.primaryDark, borderWidth: 2 } : undefined}>
      <AnimalPhoto animal={a} />
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <Badge tone="gray">Tag #{a.ear_tag}</Badge>
        <Badge tone={a.slaughter_path === 'usda_plant' ? 'green' : 'cold'}>{a.slaughter_path === 'usda_plant' ? 'USDA plant processing' : 'Custom-exempt eligible'}</Badge>
      </Row>
      <H3>{a.breed}{a.sex ? ` ${a.sex}` : ''}</H3>
      <P small muted>{[age, `${a.live_weight_lbs} lb live`, `~${a.est_dressed_weight_lbs} lb dressed meat (${a.dressed_yield_pct}%)`].filter(Boolean).join(' · ')}</P>
      <P style={{ fontWeight: '800', color: colors.primaryDark }}>{animalPriceLabel(item)}</P>
      <Row wrap gap={6}>
        {a.allows_butcher_delivery ? <Badge tone="cold">🔪 Butcher & cold-chain delivery</Badge> : null}
        {a.allows_live_pickup ? <Badge tone="amber">🛻 Live pickup</Badge> : null}
      </Row>
      <Button title={selected ? '✓ In your cart · change' : 'Select This Animal'} variant={selected ? 'secondary' : 'primary'} onPress={onSelect} />
    </Card>
  );
}

function Check({ on, onPress, children }: { on: boolean; onPress: () => void; children: React.ReactNode }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="checkbox" accessibilityState={{ checked: on }} style={{ flexDirection: 'row', gap: space.sm, alignItems: 'flex-start' }}>
      <View style={{ width: 22, height: 22, borderRadius: 5, borderWidth: 2, borderColor: on ? colors.primaryDark : colors.border, backgroundColor: on ? colors.primaryDark : colors.surface, alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
        {on ? <Text style={{ color: colors.white, fontSize: 13, fontWeight: '800' }}>✓</Text> : null}
      </View>
      <View style={{ flex: 1 }}>{children}</View>
    </Pressable>
  );
}

function Option({ on, title, hint, onPress, disabled }: { on: boolean; title: string; hint: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} accessibilityRole="radio" accessibilityState={{ checked: on, disabled }}
      style={{ borderWidth: on ? 2 : 1, borderColor: on ? colors.primaryDark : colors.border, backgroundColor: on ? colors.primarySoft : colors.surface, borderRadius: radius.md, padding: space.md, gap: 2, opacity: disabled ? 0.45 : 1 }}>
      <Text style={{ fontWeight: '800', color: colors.text, fontSize: 15 }}>{title}</Text>
      <Text style={{ color: colors.textMuted, fontSize: 13 }}>{hint}</Text>
    </Pressable>
  );
}

/**
 * Post-selection drawer: Option 1 butcher, chill & deliver (bill of sale + cut sheet), or Option 2 live
 * pickup by a gig hauler. The choice applies to every animal in this order.
 */
export function FulfillmentSheet({ item, buyerName, initial, lockedFulfillment, onClose, onConfirm }: {
  item: InventoryItem | null; buyerName: string; onClose: () => void;
  initial?: { fulfillment: LivestockFulfillment; cut_sheet: CutSheet | null } | null;
  /** Other animals already in the cart fix the order's fulfillment. */
  lockedFulfillment?: LivestockFulfillment | null;
  onConfirm: (c: { fulfillment: LivestockFulfillment; bill_of_sale_accepted: boolean; cut_sheet: CutSheet | null }) => void;
}) {
  const a = item?.animal ?? null;
  const defaultMode: LivestockFulfillment = lockedFulfillment ?? initial?.fulfillment ?? (a?.allows_butcher_delivery ? 'butcher_delivery' : 'live_pickup');
  const [mode, setMode] = useState<LivestockFulfillment>(defaultMode);
  const [cuts, setCuts] = useState<CutStyle[]>(initial?.cut_sheet?.cuts ?? ['bone_in_chops_roasts']);
  const [offal, setOffal] = useState(initial?.cut_sheet?.keep_offal ?? false);
  const [notes, setNotes] = useState(initial?.cut_sheet?.notes ?? '');
  const [bill, setBill] = useState(false);
  if (!item || !a) return null;
  const fee = processingFeeCents(a.est_dressed_weight_lbs);
  const perLb = fee - LIVESTOCK.PROCESSING_BASE_CENTS;
  const buffer = Math.round(perLb * PRICING.VARIABLE_WEIGHT_HOLD_BUFFER);
  const toggleCut = (c: CutStyle) => setCuts(cuts.includes(c) ? cuts.filter((x) => x !== c) : [...cuts, c]);
  const ok = bill && (mode === 'live_pickup' || cuts.length > 0);
  return (
    <Sheet open onClose={onClose} title={`#${a.ear_tag} ${a.breed}${a.sex ? ` ${a.sex}` : ''}`}>
      <P muted small>{a.live_weight_lbs} lb live · ~{a.est_dressed_weight_lbs} lb dressed · {animalPriceLabel(item)}</P>
      {lockedFulfillment ? <Notice tone="amber">Your cart already has an animal for “{FULFILLMENT_LABEL[lockedFulfillment]}”. One order uses one fulfillment.</Notice> : null}
      <Option on={mode === 'butcher_delivery'} disabled={!a.allows_butcher_delivery || (!!lockedFulfillment && lockedFulfillment !== 'butcher_delivery')} onPress={() => setMode('butcher_delivery')}
        title="Option 1 · Butcher, chill & deliver to my door" hint={`${a.slaughter_path === 'usda_plant' ? 'Processed at a USDA-inspected plant' : 'Custom-exempt processing for you, the owner'}, vacuum-packed and delivered ≤ 40°F by a cooler-verified driver.`} />
      <Option on={mode === 'live_pickup'} disabled={!a.allows_live_pickup || (!!lockedFulfillment && lockedFulfillment !== 'live_pickup')} onPress={() => setMode('live_pickup')}
        title="Option 2 · Live animal pickup (livestock hauler)" hint="A gig worker with a verified pickup truck and stock trailer hauls the live animal to your homestead or facility." />

      {mode === 'butcher_delivery' ? (
        <View style={{ gap: space.sm }}>
          <H3>Butcher cut sheet</H3>
          <Row wrap>{CUT_OPTIONS.map((c) => <Chip key={c.value} label={c.label} on={cuts.includes(c.value)} onPress={() => toggleCut(c.value)} />)}</Row>
          <Check on={offal} onPress={() => setOffal(!offal)}><P>Keep organ meat / offal</P></Check>
          <Field label="Notes for the butcher (optional)" value={notes} onChangeText={setNotes} placeholder="2-inch bone-in curry cubes" maxLength={300} />
          <Card tone="alt">
            <MoneyRow label="Animal" value={money(item.unit_price_cents)} />
            <MoneyRow label={`Butcher processing (est. ${a.est_dressed_weight_lbs} lb × ${money(LIVESTOCK.PROCESSING_PER_DRESSED_LB_CENTS)} + ${money(LIVESTOCK.PROCESSING_BASE_CENTS)})`} value={money(fee)} />
            <MoneyRow label="Weight hold buffer (released if unused)" value={money(buffer)} muted />
            <P small muted>Delivery: Express cold-chain from $8.99 + $0.95/mi, or Scheduled neighborhood batch from $6.99. You choose at checkout.</P>
          </Card>
        </View>
      ) : (
        <Card tone="alt">
          <MoneyRow label="Animal" value={money(item.unit_price_cents)} />
          <MoneyRow label="Livestock hauler fee" value={money(LIVESTOCK.LIVE_HAUL_FEE_CENTS)} />
          <P small muted>Plus express delivery (from $8.99 + $0.95/mi). The hauler needs a VIN-verified pickup truck with a stock crate or trailer.</P>
        </Card>
      )}

      <Check on={bill} onPress={() => setBill(!bill)}>
        <P style={{ fontWeight: '700' }}>{mode === 'butcher_delivery' ? 'Pre-slaughter ownership bill of sale' : 'Live animal bill of sale'}</P>
        <P small muted>
          I, {buyerName}, buy live animal #{a.ear_tag} and {mode === 'butcher_delivery' ? 'take ownership before slaughter. It is processed for my own use and is not for resale.' : 'take ownership when the hauler loads it.'} My name and delivery address are recorded on the bill of sale when I place the order.
        </P>
      </Check>
      <Button title={mode === 'butcher_delivery' ? 'Lock this animal & cut sheet into my cart' : 'Lock this animal into my cart'} disabled={!ok}
        onPress={() => onConfirm({ fulfillment: mode, bill_of_sale_accepted: bill, cut_sheet: mode === 'butcher_delivery' ? { cuts, keep_offal: offal, notes: notes.trim() || null } : null })} />
    </Sheet>
  );
}

export function CutSheetSummary({ sheet }: { sheet: CutSheet | null | undefined }) {
  if (!sheet) return null;
  const labels = sheet.cuts.map((c) => CUT_OPTIONS.find((o) => o.value === c)?.label ?? c);
  return <P small muted>🔪 {labels.join(', ')}{sheet.keep_offal ? ' · keep offal' : ''}{sheet.notes ? ` · “${sheet.notes}”` : ''}</P>;
}

export function AnimalStatusBadge({ status }: { status: LiveAnimal['status'] }) {
  return <Badge tone={status === 'available' ? 'green' : status === 'reserved' ? 'amber' : status === 'in_processing' ? 'cold' : 'gray'}>{ANIMAL_STATUS_LABEL[status]}</Badge>;
}

/** "Picked this morning" / "Picked today" / "Picked 2 days ago". */
export function harvestLabel(iso: string | null | undefined) {
  if (!iso) return null;
  const d = new Date(iso), now = new Date();
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400_000);
  if (days <= 0) return d.getHours() < 12 ? 'Picked this morning' : 'Picked today';
  if (days === 1) return 'Picked yesterday';
  return `Picked ${days} days ago`;
}
