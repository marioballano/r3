export interface FacadeRecipe {
  vertexShader: string;
  fragmentShader: string;
  texture?: string;
}

export interface PreparedWorld {
  commit(): void;
  discard(): void;
}
