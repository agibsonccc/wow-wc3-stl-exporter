import urlWithParams from '../../src/common/urlwithparams';

export function localAssetUrl(src, params) {
  return urlWithParams(`${window.location.origin}/assets?path=${encodeURIComponent(src)}`, params);
}

function hiveUrl(src, params) {
  return urlWithParams(`https://www.hiveworkshop.com/casc-contents?path=${encodeURIComponent(src)}`, params);
}

function hasLocalAssetBridge() {
  return window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
}

const LOCAL_BRIDGE_FORMATS = new Set([
  'blp', 'dds', 'gif', 'jpeg', 'jpg', 'mdl', 'mdx', 'png', 'tga', 'webp',
]);

function localBridgeServes(src) {
  let path = src.replace(/\\/g, '/');
  let localNamespace = path.startsWith('aow/')
    || path.startsWith('replaceabletextures/teamcolor/')
    || path.startsWith('replaceabletextures/teamglow/');

  return localNamespace && /\.(?:blp|dds|gif|jpe?g|mdl|mdx|png|tga|webp)$/i.test(path);
}

export async function findLocalAsset(src, params) {
  if (!hasLocalAssetBridge()) {
    return null;
  }

  let url = localAssetUrl(src.toLowerCase(), params);

  try {
    let response = await fetch(url, { method: 'HEAD' });
    let resolvedFormat = response.headers.get('X-Warcraft-Asset-Format');

    if (!resolvedFormat) {
      let match = src.match(/\.([^.\\/]+)$/);

      resolvedFormat = match ? match[1].toLowerCase() : '';
    }

    return response.ok && LOCAL_BRIDGE_FORMATS.has(resolvedFormat) ? url : null;
  } catch (e) {
    return null;
  }
}

export async function localOrHiveFallback(src, params) {
  src = src.toLowerCase();

  let localAsset = await findLocalAsset(src, params);

  if (localAsset) {
    return localAsset;
  }

  return hiveUrl(src, params);
}

export default function localOrHive(src, params) {
  src = src.toLowerCase();

  if (hasLocalAssetBridge() && localBridgeServes(src)) {
    return localAssetUrl(src, params);
  } else {
    return hiveUrl(src, params);
  }
}
