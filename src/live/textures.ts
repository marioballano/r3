import * as THREE from 'three';

export interface TextureLease {
  texture: THREE.Texture;
  release(): void;
}

interface Asset {
  texture: THREE.Texture;
  bitmap: ImageBitmap;
  bytes: number;
  users: number;
}

const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_PIXELS = 2048 * 2048;
const MAX_DECODED_BYTES = 48 * 1024 * 1024;

export class LiveTextures {
  private assets = new Map<string, Asset>();
  private bytes = 0;

  async acquire(url: string, colorSpace: THREE.ColorSpace, signal: AbortSignal): Promise<TextureLease> {
    signal.throwIfAborted();
    const source = new URL(url);
    const entry = /^\/__r3\/live\/asset\/[^/]+\/(.+)$/.exec(source.pathname)?.[1];
    if (source.origin !== location.origin || !entry) throw new Error('Use an imported world asset for textures');
    const key = `${colorSpace}:${entry}`;
    let asset = this.assets.get(key);
    if (!asset) {
      const response = await fetch(source, { signal });
      if (!response.ok) throw new Error(`Could not load world texture (${response.status})`);
      const blob = await response.blob();
      if (blob.size > MAX_SOURCE_BYTES) throw new Error('World texture exceeds the source byte budget');
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'flipY' });
      const pixels = bitmap.width * bitmap.height;
      const bytes = pixels * 4;
      if (signal.aborted || pixels > MAX_PIXELS || this.bytes + bytes > MAX_DECODED_BYTES) {
        bitmap.close();
        signal.throwIfAborted();
        throw new Error('World texture exceeds the decoded texture budget');
      }
      const texture = new THREE.Texture(bitmap);
      texture.colorSpace = colorSpace;
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.needsUpdate = true;
      asset = { texture, bitmap, bytes, users: 0 };
      this.assets.set(key, asset);
      this.bytes += bytes;
    }
    const active = asset;
    active.users++;
    let released = false;
    return {
      texture: active.texture,
      release: () => {
        if (released) return;
        released = true;
        if (--active.users) return;
        this.assets.delete(key);
        this.bytes -= active.bytes;
        active.texture.dispose();
        active.bitmap.close();
      },
    };
  }
}
