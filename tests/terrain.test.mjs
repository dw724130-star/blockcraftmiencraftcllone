// For offline Node 24 tests, set THREE_MODULE to a local three.module.js (r169).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { BLOCK } from '../js/blocks.js';

const offline = { skip: !process.env.THREE_MODULE && 'Set THREE_MODULE to the local Three.js module' };

async function setup(t, seed = 'cave') {
  const { registerHooks } = await import('node:module');
  const url = pathToFileURL(process.env.THREE_MODULE).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'three' || specifier.endsWith('/three@0.169.0/build/three.module.js')) return { url, shortCircuit: true };
      return next(specifier, context);
    }
  });
  t.after(() => hooks.deregister());
  const three = await import(url);
  const { World, CHUNK_HEIGHT } = await import('../js/world.js');
  const textures = { atlasTexture: null, getUV: () => ({ u0: 0, v0: 0, u1: 1, v1: 1 }) };
  const world = new World(new three.Scene(), textures, { seed, useWorkers: false, shaders: 'low' });
  t.after(() => world.dispose());
  const { EntityManager } = await import('../js/mobs.js');
  return { world, three, CHUNK_HEIGHT, entities: new EntityManager(world.scene, world, {}) };
}

test('generated road junctions and hairpins have walkable slopes', offline, async t => {
  const { world } = await setup(t, 'speed');
  const sample = {};
  function height(x, z) {
    const cx = x >> 4, cz = z >> 4;
    const hits = world._getRoadSegmentsForChunk(cx, cz).cells[(cx & 31) + (cz & 31) * 32];
    if (hits && world._sampleRoad(hits, x, z, sample).minD <= 2.05) return world._roadHeight(sample);
  }
  let pairs = 0;
  for (let z = -190; z <= 190; z++) {
    for (let x = -190; x <= 190; x++) {
      const y = height(x, z);
      if (y === undefined) continue;
      for (const next of [height(x + 1, z), height(x, z + 1)]) {
        if (next === undefined) continue;
        assert.ok(Math.abs(y - next) <= 1, `Road ledge at ${x}, ${z}`);
        pairs++;
      }
    }
  }
  assert.ok(pairs > 5000);
});

test('far terrain encloses an unlit cave and closes only the current outer edge', offline, async t => {
  const { world, three: { Raycaster, Vector3 }, CHUNK_HEIGHT } = await setup(t);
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

test('curved paths cross negative chunk boundaries and keep level junctions', offline, async t => {
  const { world } = await setup(t);
  const seg = {
    profileX: [-20, -8, 0, 8, 18, 25], profileZ: [0, 3, 12, 3, 0, 0],
    ay: 70, by: 73
  };
  const west = world._indexRoads([seg], -1, 0);
  const east = world._indexRoads([seg], 0, 0);
  for (const hits of [west[31], east[0]]) {
    const sample = world._sampleRoad(hits, 0, 12, {});
    assert.equal(sample.minD, 0);
    assert.equal(sample.closeCount, 1);
    assert.ok(Number.isFinite(world._roadHeight(sample)));
  }
  const heights = world._roadProfile(seg);
  assert.equal(heights[0], seg.ay);
  assert.equal(heights.at(-1), seg.by);
  for (let i = 1; i < heights.length; i++) {
    const limit = (seg.distance[i] - seg.distance[i - 1]) * 0.44;
    assert.ok(Math.abs(heights[i] - heights[i - 1]) < limit + 0.001);
  }
});

test('animal eyes use paired pixel quads with individual flash materials', offline, async t => {
  const { entities, three } = await setup(t);
  const types = 'cow pig sheep chicken rabbit wolf zebra deer fox duck bird fish butterfly turtle camel goat frog panda polar_bear';
  for (const type of types.split(' ')) {
    const spawn = () => entities.spawnMob(type, 0, 80, 0).mesh.getObjectByName('pixel-eyes');
    const a = spawn(), b = spawn();
    assert.ok(a && b, type);
    assert.equal(a.geometry.index.count, 12);
    assert.equal(a.material.map.magFilter, three.NearestFilter);
    assert.equal(a.geometry, b.geometry);
    assert.equal(a.material.map, b.material.map);
    assert.notEqual(a.material, b.material);
    const positions = a.geometry.getAttribute('position');
    for (const first of [0, 4]) {
      const points = [first, first + 1, first + 2].map(i => new three.Vector3().fromBufferAttribute(positions, i));
      const normal = three.Triangle.getNormal(...points, new three.Vector3());
      assert.ok(normal.dot(points[0]) > 0, type);
    }
  }
});

test('column and bed caches respond to edits, and villagers can route through a doorway', offline, async t => {
  const { world, entities, CHUNK_HEIGHT } = await setup(t);
  const data = new Uint8Array(CHUNK_HEIGHT * 256);
  data.fill(BLOCK.STONE, 0, 12 * 256);
  world._finalizeChunk(0, 0, data, 11);
  assert.equal(world.getSurfaceY(2, 3), 12);
  world.setBlock(2, 17, 3, BLOCK.STONE);
  assert.equal(world.getSurfaceY(2, 3), 18);
  world.setBlock(2, 17, 3, BLOCK.AIR);
  assert.equal(world.getSurfaceY(2, 3), 12);
  entities._bedScansThisFrame = 0;
  assert.equal(entities._getBedsInChunk(0, 0).length, 0);
  world.setBlock(10, 12, 8, BLOCK.BED);
  world.setBlock(10, 12, 7, BLOCK.BED_HEAD_N);
  assert.equal(entities._getBedsInChunk(0, 0).length, 1);
  for (let z = 0; z < 16; z++) {
    world.setBlock(5, 12, z, z === 4 ? BLOCK.OAK_DOOR_B : BLOCK.STONE);
    world.setBlock(5, 13, z, z === 4 ? BLOCK.OAK_DOOR_T : BLOCK.STONE);
  }
  const path = entities._computeVillagerPath(1, 12, 8, 10, 12, 8);
  assert.ok(path.some(p => p.x === 5 && p.z === 4));
  assert.ok(Math.abs(path.at(-1).x - 10) + Math.abs(path.at(-1).z - 8) <= 1);
});

test('the camera selects animals and uploaded NPC instances in either direction', offline, async t => {
  const { entities, world, three } = await setup(t);
  const player = { pos: new three.Vector3(0, 80, 0) };
  const camera = new three.PerspectiveCamera(70, 1.6, 0.1, 200);
  camera.position.copy(player.pos);
  const front = entities.spawnMob('cow', 0, 80, -20);
  const back = entities.spawnMob('cow', 0, 80, 20);
  const villager = entities.spawnMob('villager', 0, 80, -20);
  const pool = entities._npcPools[villager._npcPoolKey];
  entities.prepareRender(player, world.cullTerrain(camera, false), false);
  assert.ok(front.mesh.visible && !back.mesh.visible);
  assert.equal(pool.head.count, 1);
  assert.equal(pool.head.instanceMatrix.updateRanges[0].count, 16);
  camera.rotation.y = Math.PI;
  entities.prepareRender(player, world.cullTerrain(camera, false), false);
  assert.ok(back.mesh.visible && !front.mesh.visible);
  assert.equal(pool.head.count, 0);
});
