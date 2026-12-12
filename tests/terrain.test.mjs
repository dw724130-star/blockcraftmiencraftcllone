// For offline Node 24 tests, set THREE_MODULE to a local three.module.js (r169).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { BLOCK } from '../js/blocks.js';

test('far terrain encloses an unlit cave and closes only the current outer edge', {
  skip: !process.env.THREE_MODULE && 'Set THREE_MODULE to the local Three.js module'
}, async t => {
  const { registerHooks } = await import('node:module');
  const url = pathToFileURL(process.env.THREE_MODULE).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('/three@0.169.0/build/three.module.js')) return { url, shortCircuit: true };
      return next(specifier, context);
    }
  });
  t.after(() => hooks.deregister());
  const { Scene, Raycaster, Vector3 } = await import(url);
  const { World, CHUNK_HEIGHT } = await import('../js/world.js');
  const textures = { atlasTexture: null, getUV: () => ({ u0: 0, v0: 0, u1: 1, v1: 1 }) };
  const world = new World(new Scene(), textures, { seed: 'cave', useWorkers: false, shaders: 'low' });
  t.after(() => world.dispose());
  for (let z = -1; z <= 1; z++) {
    for (let x = -1; x <= 1; x++) {
      const data = new Uint8Array(CHUNK_HEIGHT * 256);
      data.fill(BLOCK.STONE, 0, 50 * 256);
      for (let y = 18; y < 23; y++) {
        for (let row = 6; row < 11; row++) {
          const start = y * 256 + row * 16 + 6;
          data.fill(BLOCK.AIR, start, start + 5);
        }
      }
      world._finalizeChunk(x, z, data, 49);
    }
  }
  for (const c of world.chunks.values()) world.buildChunkMesh(c, true);
  const center = world.chunks.get(world.chunkKey(0, 0));
  const ray = new Raycaster();
  for (const axis of ['x', 'y', 'z']) {
    for (const direction of [-1, 1]) {
      const vector = new Vector3();
      vector[axis] = direction;
      ray.set(new Vector3(8.5, 20.5, 8.5), vector);
      assert.ok(ray.intersectObjects(center.meshes).length, 'Missing face ' + axis + direction);
    }
  }
  ray.set(new Vector3(8, 20, 8), new Vector3(1, 0, 0));
  for (const [limit, distance] of [[0, 8], [2, 24], [0, 8]]) {
    world._refreshChunkVisibility(0, 0, limit);
    assert.equal(ray.intersectObject(world._caveEdges)[0].distance, distance);
  }
});
