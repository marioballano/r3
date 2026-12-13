import type { XRHandSpace } from 'three';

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
