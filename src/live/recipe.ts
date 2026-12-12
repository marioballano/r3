export interface ShaderRecipe {
  vertexShader: string;
  fragmentShader: string;
}

export interface FacadeRecipe extends ShaderRecipe {
  texture?: string;
}

export type Triple = [number, number, number];

export interface PropInstance {
  position: Triple;
  scale: Triple;
  rotation?: Triple;
  color?: number;
}

export interface PropBatch {
  name: string;
  shape: 'box' | 'sphere' | 'cylinder' | { positions: Float32Array; uv?: Float32Array; indices?: Uint16Array | Uint32Array };
  texture?: string;
  shader?: ShaderRecipe;
  transparent?: boolean;
  instances: PropInstance[];
}

export interface PropsRecipe {
  kind: 'props';
  scope?: 'city' | 'world';
  batches: PropBatch[];
}

export interface CityRecipe {
  layout: 'hilbert' | 'rows';
  spacing: number;
  width: number;
  height: number;
  /** Roof width as a fraction of the footprint. The door and ground-level walls keep their alignment. */
  taper: number;
}

export interface RoomRecipe {
  halfWidth: number;
  height: number;
  wall: number;
  floor: number;
  ceiling: number;
  trim: number;
  grid: number;
  corridorWidth: number;
  corridorHeight: number;
}

export interface PreparedWorld {
  ready?(): boolean;
  valid?(): boolean;
  commit(): void;
  discard(): void;
}
