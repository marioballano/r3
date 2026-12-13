import type { XRHandSpace } from 'three';

export const FINGERTIPS = ['index-finger-tip', 'middle-finger-tip', 'ring-finger-tip', 'pinky-finger-tip', 'thumb-tip'] as const;
const FINGERS = ['middle', 'ring', 'pinky'] as const;

/** Thumb-to-finger contact, allowing for the size of the tracked fingertip joints. */
export function fingerPinch(hand: XRHandSpace, finger: 'index' | 'middle', held: boolean) {
  const thumb = hand.joints['thumb-tip'];
  const tip = hand.joints[`${finger}-finger-tip`];
  if (!hand.visible || !thumb?.visible || !tip?.visible) return false;
  const size = (thumb.jointRadius ?? 0) + (tip.jointRadius ?? 0);
  const reach = Math.min(0.048, Math.max(finger === 'middle' ? 0.035 : 0.027, size + 0.018)) + (held ? 0.013 : 0);
  return thumb.position.distanceToSquared(tip.position) <= reach ** 2;
}

/** A loose fist is an alternative to finding the middle fingertip while both hands are moving. */
export function closedHand(hand: XRHandSpace, held: boolean) {
  const wrist = hand.joints.wrist;
  if (!hand.visible || !wrist?.visible) return false;
  let curled = 0;
  for (const finger of FINGERS) {
    const base = hand.joints[`${finger}-finger-phalanx-proximal`];
    const tip = hand.joints[`${finger}-finger-tip`];
    if (!base?.visible || !tip?.visible) continue;
    const lengthSq = base.position.distanceToSquared(wrist.position);
    if (lengthSq >= 0.035 ** 2 && tip.position.distanceToSquared(wrist.position) <= lengthSq * (held ? 1.42 : 1.29) ** 2) curled++;
  }
  return curled >= 2;
}

/** A curled pointing hand can look like a fist. Prefer the fingertip actually touching the thumb. */
export function indexPinch(hand: XRHandSpace, held = false) {
  if (!fingerPinch(hand, 'index', held)) return false;
  const thumb = hand.joints['thumb-tip']!, index = hand.joints['index-finger-tip']!;
  const middle = hand.joints['middle-finger-tip'];
  return !middle?.visible || thumb.position.distanceTo(index.position) + (held ? -0.004 : 0.004)
    < thumb.position.distanceTo(middle.position);
}

export function swimGrip(hand: XRHandSpace, held = false) {
  if (indexPinch(hand)) return false;
  if (fingerPinch(hand, 'middle', held)) return true;
  if (!closedHand(hand, held)) return false;
  // Pointing often curls all three lower fingers too.
  const wrist = hand.joints.wrist!, tip = hand.joints['index-finger-tip'];
  const base = hand.joints['index-finger-phalanx-proximal'];
  return !tip?.visible || !base?.visible || tip.position.distanceToSquared(wrist.position)
    < base.position.distanceToSquared(wrist.position) * (held ? 1.65 : 1.5) ** 2;
}

/** Wrist pose for an open hand with its three main fingers extended. */
export function openWrist(hand: XRHandSpace, extension = 1.65) {
  const { wrist, 'index-finger-tip': index, 'middle-finger-tip': middle, 'ring-finger-tip': ring,
    'middle-finger-phalanx-proximal': base } = hand.joints;
  if (!hand.visible || !wrist?.visible || !base?.visible || !index?.visible || !middle?.visible || !ring?.visible) return;
  const length = wrist.position.distanceToSquared(base.position);
  if (length < 0.04 ** 2) return;
  const extended = extension ** 2 * length;
  if ([index, middle, ring].some(joint => joint.position.distanceToSquared(wrist.position) < extended)) return;
  return wrist.position;
}
