const assert = require('node:assert/strict');
const test = require('node:test');
const Layer = require('../dist/cjs/parsers/mdlx/layer').default;
const { LayerTexture } = require('../dist/cjs/parsers/mdlx/layer');
const Material = require('../dist/cjs/parsers/mdlx/material').default;
const Model = require('../dist/cjs/parsers/mdlx/model').default;

test('v1100+ text MDL reads merged HD texture slots', () => {
  const source = `Version { FormatVersion 1200, }
Model "HD fixture" { NumGeosets 0, NumBones 0, BlendTime 0, }
Textures 0 { }
Materials 1 {
  Material {
    Layer {
      FilterMode Transparent,
      TwoSided,
      ShaderTypeId 1,
      static TextureID 0,
      static NormalTextureID 1,
      static ORMTextureID 2,
      static EmissiveTextureID 3,
      static TeamColorTextureID 4,
      static ReflectionsTextureID 5,
    }
  }
}`;
  const model = new Model();

  model.load(source);

  const layer = model.materials[0].layers[0];

  assert.equal(layer.shaderTypeId, 1);
  assert.equal(layer.textureId, 0);
  assert.deepEqual(layer.textures.map(({ id, type }) => ({ id, type })), [
    { id: 0, type: 0 },
    { id: 1, type: 1 },
    { id: 2, type: 2 },
    { id: 3, type: 3 },
    { id: 4, type: 4 },
    { id: 5, type: 5 },
  ]);
});

test('v1100+ merged HD texture slots survive an MDL round trip', () => {
  const source = new Model();
  const material = new Material();
  const layer = new Layer();

  source.version = 1200;
  layer.shaderTypeId = 1;
  layer.textureId = 0;

  for (let type = 0; type < 6; type++) {
    const texture = new LayerTexture();

    texture.id = type;
    texture.type = type;
    layer.textures.push(texture);
  }

  material.layers.push(layer);
  source.materials.push(material);

  const mdl = source.saveMdl();
  const roundTrip = new Model();

  assert.match(mdl, /ShaderTypeId 1/);
  assert.match(mdl, /static NormalTextureID 1/);
  assert.match(mdl, /static ReflectionsTextureID 5/);

  roundTrip.load(mdl);

  assert.deepEqual(roundTrip.materials[0].layers[0].textures.map(({ id, type }) => ({ id, type })), [
    { id: 0, type: 0 },
    { id: 1, type: 1 },
    { id: 2, type: 2 },
    { id: 3, type: 3 },
    { id: 4, type: 4 },
    { id: 5, type: 5 },
  ]);
});
