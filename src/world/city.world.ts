import type { CityRecipe } from '../live/recipe';

export default function city(): CityRecipe {
  return { layout: 'hilbert', spacing: 1, width: 1, height: 1, taper: 1 };
}
