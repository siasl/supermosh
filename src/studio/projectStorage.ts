import { findKeyframeIndices } from "./engine";
import {
  cloneDecoderConfig,
  type PacketSlab,
  packRawPacketsToSlab,
  unpackSlabToPackets,
} from "./packetSlab";
import type { FitMode, IngestMode, MediaItem, TimelineClip } from "./types";

const DB_NAME = "supermosh-studio-v1";
const DB_VERSION = 1;
const STORE_PROJECT = "project";
const STORE_MEDIA = "media";
const PROJECT_KEY = "current";

export type PersistedProject = {
  version: 1;
  savedAt: number;
  projectWidth: number;
  projectHeight: number;
  userPickedResolution: boolean;
  bloomSyncTime: boolean;
  decoderConfig: VideoDecoderConfig | null;
  clips: TimelineClip[];
  mediaOrder: string[];
  playheadFrame: number;
  selectedClipId: string | null;
  activeSourceMediaId: string | null;
};

type PersistedMediaRecord = {
  id: string;
  name: string;
  file: File;
  compatibleFile?: File;
  packed: PacketSlab;
  decoderConfig: VideoDecoderConfig | null;
  thumbnailBlobs: Blob[];
  fps: number;
  durationSec: number;
  width: number;
  height: number;
  fitMode?: FitMode;
  ingestMs?: number;
  ingestMode?: IngestMode;
};

export type RestoredWorkspace = {
  project: PersistedProject;
  medias: MediaItem[];
};

let dbPromise: Promise<IDBDatabase | null> | null = null;

const openDb = (): Promise<IDBDatabase | null> => {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECT)) {
          db.createObjectStore(STORE_PROJECT);
        }
        if (!db.objectStoreNames.contains(STORE_MEDIA)) {
          db.createObjectStore(STORE_MEDIA, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
};

const runTx = <T>(
  db: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => IDBRequest<T> | void,
): Promise<T | undefined> =>
  new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result: T | undefined;
    try {
      const req = fn(tx);
      if (req) {
        req.onsuccess = () => {
          result = req.result;
        };
      }
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });

export const saveMediaRecord = async (item: MediaItem): Promise<boolean> => {
  if (item.status !== "ready" || item.pkts.length === 0) return false;
  const db = await openDb();
  if (!db) return false;

  const packed =
    item.packedSlab ??
    packRawPacketsToSlab(
      item.pkts.map((p) => ({
        data: p.data,
        isKey: p.type === "key",
        timestamp: p.timestamp,
        duration: p.duration,
      })),
    ).packed;

  const record: PersistedMediaRecord = {
    id: item.id,
    name: item.name,
    file: item.file,
    ...(item.compatibleFile ? { compatibleFile: item.compatibleFile } : {}),
    packed,
    decoderConfig: item.decoderConfig
      ? cloneDecoderConfig(item.decoderConfig)
      : null,
    thumbnailBlobs: item.thumbnailBlobs ?? [],
    fps: item.fps,
    durationSec: item.durationSec,
    width: item.width,
    height: item.height,
    fitMode: item.fitMode ?? "contain",
    ingestMs: item.ingestMs,
    ingestMode: item.ingestMode,
  };

  try {
    await runTx(db, STORE_MEDIA, "readwrite", (tx) =>
      tx.objectStore(STORE_MEDIA).put(record),
    );
    return true;
  } catch {
    return false;
  }
};

export const deleteMediaRecord = async (mediaId: string): Promise<void> => {
  const db = await openDb();
  if (!db) return;
  try {
    await runTx(db, STORE_MEDIA, "readwrite", (tx) =>
      tx.objectStore(STORE_MEDIA).delete(mediaId),
    );
  } catch {
    // ignore storage errors
  }
};

export const saveProjectState = async (
  project: PersistedProject,
): Promise<boolean> => {
  const db = await openDb();
  if (!db) return false;

  const safeProject: PersistedProject = {
    ...project,
    decoderConfig: project.decoderConfig
      ? cloneDecoderConfig(project.decoderConfig)
      : null,
  };

  try {
    await runTx(db, STORE_PROJECT, "readwrite", (tx) =>
      tx.objectStore(STORE_PROJECT).put(safeProject, PROJECT_KEY),
    );
    return true;
  } catch {
    return false;
  }
};

export const loadWorkspaceFromStorage =
  async (): Promise<RestoredWorkspace | null> => {
    const db = await openDb();
    if (!db) return null;

    try {
      const project = await runTx<PersistedProject | undefined>(
        db,
        STORE_PROJECT,
        "readonly",
        (tx) => tx.objectStore(STORE_PROJECT).get(PROJECT_KEY),
      );
      if (!project || project.version !== 1) return null;

      const allMedia =
        (await runTx<PersistedMediaRecord[]>(
          db,
          STORE_MEDIA,
          "readonly",
          (tx) => tx.objectStore(STORE_MEDIA).getAll(),
        )) ?? [];

      const byId = new Map(allMedia.map((m) => [m.id, m]));
      const orderedIds =
        project.mediaOrder.length > 0
          ? project.mediaOrder
          : allMedia.map((m) => m.id);

      const restoredMedias: MediaItem[] = [];
      for (const id of orderedIds) {
        const rec = byId.get(id);
        if (!rec || !rec.packed) continue;

        const pkts = unpackSlabToPackets(rec.packed);
        if (pkts.length === 0) continue;

        const thumbnails = (rec.thumbnailBlobs ?? []).map((b) =>
          URL.createObjectURL(b),
        );
        restoredMedias.push({
          id: rec.id,
          name: rec.name,
          file: rec.file,
          compatibleFile: rec.compatibleFile,
          url: URL.createObjectURL(rec.file),
          poster: thumbnails[0] ?? "",
          thumbnails,
          thumbnailBlobs: rec.thumbnailBlobs ?? [],
          packedSlab: rec.packed,
          pkts,
          keyframeIndices: findKeyframeIndices(pkts),
          decoderConfig: rec.decoderConfig,
          fps: rec.fps,
          durationSec: rec.durationSec,
          width: rec.width,
          height: rec.height,
          fitMode: rec.fitMode ?? "contain",
          status: "ready",
          statusDetail: "",
          progress: 1,
          error: "",
          ingestMs: rec.ingestMs,
          ingestMode: rec.ingestMode ?? "cached",
        });
      }

      if (restoredMedias.length === 0 && project.clips.length === 0) {
        return null;
      }

      const validIds = new Set(restoredMedias.map((m) => m.id));
      const validClips = project.clips.filter((c) => validIds.has(c.mediaId));

      return {
        project: { ...project, clips: validClips },
        medias: restoredMedias,
      };
    } catch {
      return null;
    }
  };

export const clearSavedWorkspace = async (): Promise<void> => {
  const db = await openDb();
  if (!db) return;
  try {
    await runTx(db, [STORE_PROJECT, STORE_MEDIA], "readwrite", (tx) => {
      tx.objectStore(STORE_PROJECT).clear();
      tx.objectStore(STORE_MEDIA).clear();
    });
  } catch {
    // ignore
  }
};
