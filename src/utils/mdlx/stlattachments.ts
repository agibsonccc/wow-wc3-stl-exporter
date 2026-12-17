export type StlAttachmentPoint = [number, number, number];

export interface StlAttachmentGroup {
  triangleCount: number;
  vertProperties: Float32Array;
}

export interface StlAttachmentConnector {
  first: StlAttachmentPoint;
  gap: number;
  second: StlAttachmentPoint;
}

interface AttachmentBounds {
  diagonal: number;
  maximum: StlAttachmentPoint;
  minimum: StlAttachmentPoint;
}

interface AttachmentCandidate {
  group: StlAttachmentGroup;
  samples: StlAttachmentPoint[];
}

interface AttachmentEdge extends StlAttachmentConnector {
  firstCandidate: number;
  secondCandidate: number;
  squaredGap: number;
}

interface IndexedAttachmentSample {
  candidate: number;
  point: StlAttachmentPoint;
}

interface SymmetricEigenvalues {
  largest: number;
  middle: number;
  smallest: number;
}

// Detailed exports multiply narrow authored transition cards into roughly 90
// triangles. Retain those links when their physical span is substantial; the
// span check below still rejects compact normal-map grains.
const MINIMUM_STRUCTURAL_TRIANGLES = 64;
const MAXIMUM_ATTACHMENT_CANDIDATES = 1024;
const MINIMUM_STRUCTURAL_SPAN_MULTIPLIER = 4;
// Narrow accessories often comprise several alpha-cut cards whose nearest
// vertices are farther apart than their actual faces. Eight wall widths keeps
// bridges local (3.2 mm at the 0.4 mm resin default) while spanning those
// authored feather/plume chains.
const MAXIMUM_ATTACHMENT_GAP_MULTIPLIER = 8;
const CONTACT_GAP_MULTIPLIER = 0.25;
const SAMPLE_PITCH_MULTIPLIER = 0.5;
const SAMPLE_DIAGONAL_DIVISOR = 512;

/** Eigenvalues of a real symmetric 3x3 matrix, ordered largest first. */
function symmetricEigenvalues(
  xx: number,
  xy: number,
  xz: number,
  yy: number,
  yz: number,
  zz: number,
): SymmetricEigenvalues {
  const offDiagonalEnergy = xy * xy + xz * xz + yz * yz;

  if (offDiagonalEnergy <= Number.EPSILON) {
    const values = [xx, yy, zz].sort((first, second) => second - first);

    return { largest: values[0], middle: values[1], smallest: values[2] };
  }

  const mean = (xx + yy + zz) / 3;
  const centeredX = xx - mean;
  const centeredY = yy - mean;
  const centeredZ = zz - mean;
  const scale = Math.sqrt((
    centeredX * centeredX + centeredY * centeredY + centeredZ * centeredZ
      + 2 * offDiagonalEnergy
  ) / 6);

  if (!(scale > 0)) return { largest: mean, middle: mean, smallest: mean };

  const normalizedX = centeredX / scale;
  const normalizedY = centeredY / scale;
  const normalizedZ = centeredZ / scale;
  const normalizedXy = xy / scale;
  const normalizedXz = xz / scale;
  const normalizedYz = yz / scale;
  const determinant = normalizedX * normalizedY * normalizedZ
    + 2 * normalizedXy * normalizedXz * normalizedYz
    - normalizedX * normalizedYz * normalizedYz
    - normalizedY * normalizedXz * normalizedXz
    - normalizedZ * normalizedXy * normalizedXy;
  const angle = Math.acos(Math.max(-1, Math.min(1, determinant * 0.5))) / 3;
  const largest = mean + 2 * scale * Math.cos(angle);
  const smallest = mean + 2 * scale * Math.cos(angle + Math.PI * 2 / 3);
  const middle = 3 * mean - largest - smallest;

  return { largest, middle, smallest };
}

/**
 * Decide whether an attachment actually covers a broad two-dimensional area.
 *
 * A curved necklace can have two large overall bounds just like a feather,
 * despite being only a one-dimensional cord. Principal spread catches a
 * straight cord; surface-area coverage catches a loop or curved chain. This
 * distinction lets the final solid pass reinforce authored cards without
 * inflating every normal-map bump on narrow accessories.
 */
export function isStlBroadSheetAttachmentGroup(
  group: StlAttachmentGroup,
  requestedMinimumThickness: number,
): boolean {
  if (!(Number.isFinite(requestedMinimumThickness) && requestedMinimumThickness > 0)) {
    return false;
  }

  const pointCount = Math.floor(group.vertProperties.length / 3);

  if (pointCount < 3) return false;

  let meanX = 0;
  let meanY = 0;
  let meanZ = 0;

  for (let offset = 0; offset + 2 < group.vertProperties.length; offset += 3) {
    meanX += group.vertProperties[offset];
    meanY += group.vertProperties[offset + 1];
    meanZ += group.vertProperties[offset + 2];
  }

  meanX /= pointCount;
  meanY /= pointCount;
  meanZ /= pointCount;

  let xx = 0;
  let xy = 0;
  let xz = 0;
  let yy = 0;
  let yz = 0;
  let zz = 0;

  for (let offset = 0; offset + 2 < group.vertProperties.length; offset += 3) {
    const x = group.vertProperties[offset] - meanX;
    const y = group.vertProperties[offset + 1] - meanY;
    const z = group.vertProperties[offset + 2] - meanZ;

    xx += x * x;
    xy += x * y;
    xz += x * z;
    yy += y * y;
    yz += y * z;
    zz += z * z;
  }

  const inverseCount = 1 / pointCount;
  const eigenvalues = symmetricEigenvalues(
    xx * inverseCount,
    xy * inverseCount,
    xz * inverseCount,
    yy * inverseCount,
    yz * inverseCount,
    zz * inverseCount,
  );
  const largestSpread = Math.sqrt(Math.max(0, eigenvalues.largest));
  const middleSpread = Math.sqrt(Math.max(0, eigenvalues.middle));

  // A printable card must have meaningful width as well as length. Standard
  // deviation is smaller than full span, hence the half-wall threshold.
  if (!(largestSpread > 0
    && middleSpread >= requestedMinimumThickness * 0.5)) return false;

  let surfaceArea = 0;

  for (let offset = 0; offset + 8 < group.vertProperties.length; offset += 9) {
    const ax = group.vertProperties[offset];
    const ay = group.vertProperties[offset + 1];
    const az = group.vertProperties[offset + 2];
    const abx = group.vertProperties[offset + 3] - ax;
    const aby = group.vertProperties[offset + 4] - ay;
    const abz = group.vertProperties[offset + 5] - az;
    const acx = group.vertProperties[offset + 6] - ax;
    const acy = group.vertProperties[offset + 7] - ay;
    const acz = group.vertProperties[offset + 8] - az;
    const crossX = aby * acz - abz * acy;
    const crossY = abz * acx - abx * acz;
    const crossZ = abx * acy - aby * acx;

    surfaceArea += Math.hypot(crossX, crossY, crossZ) * 0.5;
  }

  // Closed broad sheets cover their principal rectangle on two sides. A
  // curved cord or bead chain occupies only a narrow trace inside the same
  // rectangle and remains well below this conservative coverage ratio.
  return surfaceArea >= largestSpread * middleSpread * 6;
}

function attachmentBounds(group: StlAttachmentGroup): AttachmentBounds | null {
  const minimum: StlAttachmentPoint = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const maximum: StlAttachmentPoint = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  for (let offset = 0; offset + 2 < group.vertProperties.length; offset += 3) {
    for (let axis = 0; axis < 3; axis++) {
      const value = group.vertProperties[offset + axis];

      if (!Number.isFinite(value)) return null;
      minimum[axis] = Math.min(minimum[axis], value);
      maximum[axis] = Math.max(maximum[axis], value);
    }
  }

  const diagonal = Math.hypot(
    maximum[0] - minimum[0],
    maximum[1] - minimum[1],
    maximum[2] - minimum[2],
  );

  return diagonal > 0 ? { diagonal, maximum, minimum } : null;
}

function cellKey(x: number, y: number, z: number, pitch: number): string {
  return `${Math.floor(x / pitch)},${Math.floor(y / pitch)},${Math.floor(z / pitch)}`;
}

function attachmentSamples(
  group: StlAttachmentGroup,
  bounds: AttachmentBounds,
  minimumThickness: number,
): StlAttachmentPoint[] {
  // Very large bodies need enough samples around their whole surface, not a
  // fixed prefix of their triangle order. A mildly adaptive voxel pitch bounds
  // memory while retaining sub-wall-width placement accuracy on small parts.
  const pitch = Math.max(
    minimumThickness * SAMPLE_PITCH_MULTIPLIER,
    bounds.diagonal / SAMPLE_DIAGONAL_DIVISOR,
  );
  const occupied = new Set<string>();
  const samples: StlAttachmentPoint[] = [];

  for (let offset = 0; offset + 2 < group.vertProperties.length; offset += 3) {
    const x = group.vertProperties[offset];
    const y = group.vertProperties[offset + 1];
    const z = group.vertProperties[offset + 2];
    const key = cellKey(x, y, z, pitch);

    if (!occupied.has(key)) {
      occupied.add(key);
      samples.push([x, y, z]);
    }
  }

  return samples;
}

function attachmentFind(parent: Int32Array, value: number): number {
  let root = value;

  while (parent[root] !== root) root = parent[root];

  while (parent[value] !== value) {
    const next = parent[value];

    parent[value] = root;
    value = next;
  }

  return root;
}

function attachmentUnion(
  parent: Int32Array,
  ranks: Uint8Array,
  first: number,
  second: number,
): boolean {
  let firstRoot = attachmentFind(parent, first);
  let secondRoot = attachmentFind(parent, second);

  if (firstRoot === secondRoot) return false;

  if (ranks[firstRoot] < ranks[secondRoot]) {
    [firstRoot, secondRoot] = [secondRoot, firstRoot];
  }

  parent[secondRoot] = firstRoot;
  if (ranks[firstRoot] === ranks[secondRoot]) ranks[firstRoot] += 1;
  return true;
}

/**
 * Plan small print-safe bridges between substantial solids separated by less
 * than eight requested wall widths. The minimum spanning forest connects a
 * feather/plume chain all the way back to its body instead of greedily joining
 * only whichever two feather tips happen to be nearest.
 */
export function selectStlStructuralAttachmentGroups(
  groups: Iterable<StlAttachmentGroup>,
  requestedMinimumThickness: number,
  maximumCandidates = MAXIMUM_ATTACHMENT_CANDIDATES,
  minimumTriangles = MINIMUM_STRUCTURAL_TRIANGLES,
): StlAttachmentGroup[] {
  if (!(Number.isFinite(requestedMinimumThickness) && requestedMinimumThickness > 0)) {
    return [];
  }

  const minimumThickness = requestedMinimumThickness;
  const minimumStructuralSpan = minimumThickness * MINIMUM_STRUCTURAL_SPAN_MULTIPLIER;
  const boundedGroups = Array.from(groups, (group) => ({
    bounds: attachmentBounds(group),
    group,
  })).filter((entry): entry is { bounds: AttachmentBounds; group: StlAttachmentGroup } => (
    entry.bounds !== null
  ));

  if (boundedGroups.length === 0) return [];

  boundedGroups.sort((first, second) => (
    second.group.triangleCount - first.group.triangleCount
      || second.bounds.diagonal - first.bounds.diagonal
  ));

  // The largest valid shell is always the anchor. Remaining candidates must
  // be large enough to represent authored structure rather than relief noise.
  return boundedGroups.filter((entry, index) => (
    index === 0 || (
      entry.group.triangleCount >= minimumTriangles
      && entry.bounds.diagonal >= minimumStructuralSpan
    )
  )).slice(0, maximumCandidates).map((entry) => entry.group);
}

export function planStlAttachmentConnectors(
  groups: Iterable<StlAttachmentGroup>,
  requestedMinimumThickness: number,
  connectNearCoincidentSurfaces = false,
  maximumCandidates = MAXIMUM_ATTACHMENT_CANDIDATES,
  minimumTriangles = MINIMUM_STRUCTURAL_TRIANGLES,
): StlAttachmentConnector[] {
  const minimumThickness = requestedMinimumThickness;
  const selectedGroups = selectStlStructuralAttachmentGroups(
    groups, requestedMinimumThickness, maximumCandidates, minimumTriangles,
  );

  if (selectedGroups.length < 2) return [];

  const boundedGroups = selectedGroups.map((group) => ({
    bounds: <AttachmentBounds>attachmentBounds(group),
    group,
  }));

  const candidates: AttachmentCandidate[] = boundedGroups.map((entry) => ({
    group: entry.group,
    samples: attachmentSamples(entry.group, entry.bounds, minimumThickness),
  }));
  const maximumGap = minimumThickness * MAXIMUM_ATTACHMENT_GAP_MULTIPLIER;
  const maximumSquaredGap = maximumGap * maximumGap;
  const buckets = new Map<string, IndexedAttachmentSample[]>();
  const closestEdges = new Map<number, AttachmentEdge>();

  for (let candidate = 0; candidate < candidates.length; candidate++) {
    const samples = candidates[candidate].samples;

    for (const point of samples) {
      const cellX = Math.floor(point[0] / maximumGap);
      const cellY = Math.floor(point[1] / maximumGap);
      const cellZ = Math.floor(point[2] / maximumGap);

      for (let z = cellZ - 1; z <= cellZ + 1; z++) {
        for (let y = cellY - 1; y <= cellY + 1; y++) {
          for (let x = cellX - 1; x <= cellX + 1; x++) {
            const nearby = buckets.get(`${x},${y},${z}`);

            if (!nearby) continue;

            for (const other of nearby) {
              const dx = point[0] - other.point[0];
              const dy = point[1] - other.point[1];
              const dz = point[2] - other.point[2];
              const squaredGap = dx * dx + dy * dy + dz * dz;

              if (squaredGap > maximumSquaredGap) continue;

              const edgeKey = other.candidate * candidates.length + candidate;
              const previous = closestEdges.get(edgeKey);

              if (!previous || squaredGap < previous.squaredGap) {
                closestEdges.set(edgeKey, {
                  first: other.point,
                  firstCandidate: other.candidate,
                  gap: Math.sqrt(squaredGap),
                  second: point,
                  secondCandidate: candidate,
                  squaredGap,
                });
              }
            }
          }
        }
      }
    }

    // Do not compare a component with itself. Its samples become available
    // only after all cross-component queries for this candidate are complete.
    for (const point of samples) {
      const key = cellKey(point[0], point[1], point[2], maximumGap);
      let bucket = buckets.get(key);

      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push({ candidate, point });
    }
  }

  const edges = Array.from(closestEdges.values())
    .sort((first, second) => first.squaredGap - second.squaredGap);
  const parent = new Int32Array(candidates.length);
  const ranks = new Uint8Array(candidates.length);
  const contactGap = minimumThickness * CONTACT_GAP_MULTIPLIER;
  const connectors: StlAttachmentConnector[] = [];

  for (let candidate = 0; candidate < parent.length; candidate++) parent[candidate] = candidate;

  for (const edge of edges) {
    if (!attachmentUnion(
      parent, ranks, edge.firstCandidate, edge.secondCandidate,
    )) continue;

    // Near-coincident sampled surfaces already overlap once rasterized by a
    // slicer. Preserve that connection in the forest without adding a bump.
    if (connectNearCoincidentSurfaces || edge.gap > contactGap) {
      connectors.push({ first: edge.first, gap: edge.gap, second: edge.second });
    }
  }

  return connectors;
}
