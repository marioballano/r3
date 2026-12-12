import type { RoomRecipe } from '../live/recipe';

export default function rooms(): RoomRecipe {
  return {
    halfWidth: 5.4, height: 4.7,
    wall: 0x252d45, floor: 0x111b2d, ceiling: 0x0b0e1e, trim: 0x3c4870, grid: 0x273755,
    corridorWidth: 1.8, corridorHeight: 2.65,
  };
}
