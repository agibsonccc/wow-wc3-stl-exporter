import urlWithParams from '../../src/common/urlwithparams';

export function localAssetUrl(src, params, relativeTo = '') {
  let url = `${window.location.origin}/assets?path=${encodeURIComponent(src)}`;

  if (relativeTo) {
    url += `&relativeTo=${encodeURIComponent(relativeTo)}`;
  }

  return urlWithParams(url, params);
}

export function hiveAssetUrl(src, params) {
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

export async function findLocalAsset(src, params, relativeTo = '') {
  if (!hasLocalAssetBridge()) {
    return null;
  }

  let url = localAssetUrl(src, params, relativeTo);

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

export async function localOrHiveFallback(src, params, relativeTo = '') {
  let localAsset = await findLocalAsset(src, params, relativeTo);

  if (localAsset) {
    return localAsset;
  }

  let hiveSrc = src.toLowerCase();
  let hiveAsset = hiveAssetUrl(hiveSrc, params);

  // Some custom Reforged models retain numbered optional attachment names
  // that never existed in CASC (for example 1_HeroBladeMasterSpin.mdx next
  // to the valid unnumbered attachment). Check only this narrow class before
  // handing it to the viewer so a known remote 404 does not become a model
  // loading failure. Ordinary resources retain the single-request fast path.
  if (/\/(?:\d+_)[^/]+\.mdx$/i.test(hiveSrc)) {
    try {
      let response = await fetch(hiveAsset, { method: 'HEAD' });

      if (response.status === 404) {
        return null;
      }
    } catch (e) {
      // Preserve the normal fetch/error path when the availability probe is
      // blocked or temporarily unavailable rather than hiding a valid asset.
    }
  }

  return hiveAsset;
}

export default function localOrHive(src, params) {
  src = src.toLowerCase();

  if (hasLocalAssetBridge() && localBridgeServes(src)) {
    return localAssetUrl(src, params);
  } else {
    return hiveAssetUrl(src, params);
  }
}
