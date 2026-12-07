import type { MoshPacket } from "./types";

export type PacketSlab = {
  slab: ArrayBuffer;
  offsets: Uint32Array;
  lengths: Uint32Array;
  timestamps: Float64Array;
  durations: Float64Array;
  isKey: Uint8Array;
};

export type RawPacketInput = {
  data: Uint8Array;
  isKey: boolean;
  timestamp: number;
  duration: number;
};

export const packRawPacketsToSlab = (
  packets: RawPacketInput[],
): { packed: PacketSlab; transferables: Transferable[] } => {
  const count = packets.length;
  let totalBytes = 0;
  for (let i = 0; i < count; i++) {
    totalBytes += packets[i].data.byteLength;
  }

  const slab = new ArrayBuffer(totalBytes);
  const slabView = new Uint8Array(slab);
  const offsets = new Uint32Array(count);
  const lengths = new Uint32Array(count);
  const timestamps = new Float64Array(count);
  const durations = new Float64Array(count);
  const isKey = new Uint8Array(count);

  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const pkt = packets[i];
    const len = pkt.data.byteLength;
    offsets[i] = cursor;
    lengths[i] = len;
    timestamps[i] = pkt.timestamp;
    durations[i] = pkt.duration;
    isKey[i] = pkt.isKey ? 1 : 0;
    slabView.set(pkt.data, cursor);
    cursor += len;
  }

  const packed: PacketSlab = {
    slab,
    offsets,
    lengths,
    timestamps,
    durations,
    isKey,
  };

  return {
    packed,
    transferables: [
      slab,
      offsets.buffer,
      lengths.buffer,
      timestamps.buffer,
      durations.buffer,
      isKey.buffer,
    ],
  };
};

export const unpackSlabToPackets = (packed: PacketSlab): MoshPacket[] => {
  const count = packed.lengths.length;
  const out = new Array<MoshPacket>(count);
  for (let i = 0; i < count; i++) {
    out[i] = {
      data: new Uint8Array(packed.slab, packed.offsets[i], packed.lengths[i]),
      type: packed.isKey[i] ? "key" : "delta",
      timestamp: packed.timestamps[i],
      duration: packed.durations[i],
    };
  }
  return out;
};

export const toDescriptionBytes = (
  desc: AllowSharedBufferSource | undefined,
): Uint8Array | null => {
  if (!desc) return null;
  if (desc instanceof ArrayBuffer) {
    return new Uint8Array(desc);
  }
  if (ArrayBuffer.isView(desc)) {
    return new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
  }
  return null;
};

export const areDescriptionsEqual = (
  a: AllowSharedBufferSource | undefined | null,
  b: AllowSharedBufferSource | undefined | null,
): boolean => {
  const bytesA = a ? toDescriptionBytes(a) : null;
  const bytesB = b ? toDescriptionBytes(b) : null;
  if (!bytesA || !bytesB) return false;
  if (bytesA.byteLength !== bytesB.byteLength) return false;
  for (let i = 0; i < bytesA.byteLength; i++) {
    if (bytesA[i] !== bytesB[i]) return false;
  }
  return true;
};

export const deriveAvcCodecFromDescription = (
  codec: string,
  desc: Uint8Array | null,
): string => {
  if (
    desc &&
    desc.byteLength >= 4 &&
    desc[0] === 0x01 &&
    /^avc[13]\./i.test(codec)
  ) {
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `avc1.${hex(desc[1])}${hex(desc[2])}${hex(desc[3])}`;
  }
  return codec;
};

export const cloneDecoderConfig = (
  config: VideoDecoderConfig,
): VideoDecoderConfig => {
  const desc = toDescriptionBytes(config.description);
  const descCopy = desc ? desc.slice() : null;
  const codec = deriveAvcCodecFromDescription(config.codec, descCopy);
  return {
    ...config,
    codec,
    ...(descCopy ? { description: descCopy } : {}),
  };
};
