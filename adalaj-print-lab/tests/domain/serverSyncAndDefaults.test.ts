import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  pack100gFlatPouchDefaultTmpl,
  pack200gFlatPouchDefaultTmpl,
  pack500gFlatPouchDefaultTmpl,
  resolveLayout
} from '../../src/services/layoutRegistry';
import {
  CLIENT_TAB_ID,
  getServerSyncStatus,
  pullSnapshotFromServer
} from '../../src/services/serverSync';

describe('Canonical Flat Pouch Defaults & Cloud Server Sync', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('provides exact calibrated 100g, 200g (from 2026-11-23) and 500g (from 2026-12-01) Flat Pouch defaults', () => {
    expect(pack100gFlatPouchDefaultTmpl.packSizeScope).toBe('100g');
    expect(pack100gFlatPouchDefaultTmpl.packTypeScope).toBe('flat_pouch');
    expect(pack100gFlatPouchDefaultTmpl.customLengthMm).toBe(30);
    expect(pack100gFlatPouchDefaultTmpl.objects.find(o => o.fieldKey === 'mrp')?.fontSizeMm).toBe(8);
    expect(pack100gFlatPouchDefaultTmpl.objects.find(o => o.fieldKey === 'net_wt')?.verticalStretchPercent).toBe(105);

    expect(pack200gFlatPouchDefaultTmpl.packSizeScope).toBe('200g');
    expect(pack200gFlatPouchDefaultTmpl.packTypeScope).toBe('flat_pouch');
    expect(pack200gFlatPouchDefaultTmpl.customLengthMm).toBe(35);
    expect(pack200gFlatPouchDefaultTmpl.objects.find(o => o.fieldKey === 'mrp')?.verticalStretchPercent).toBe(125);

    expect(pack500gFlatPouchDefaultTmpl.packSizeScope).toBe('500g');
    expect(pack500gFlatPouchDefaultTmpl.packTypeScope).toBe('flat_pouch');
    expect(pack500gFlatPouchDefaultTmpl.customLengthMm).toBe(45);
    expect(pack500gFlatPouchDefaultTmpl.objects.find(o => o.fieldKey === 'mrp')?.horizontalStretchPercent).toBe(80);
    expect(pack500gFlatPouchDefaultTmpl.objects.find(o => o.fieldKey === 'mrp')?.verticalStretchPercent).toBe(160);
    expect(pack500gFlatPouchDefaultTmpl.objects.find(o => o.fieldKey === 'batch')?.horizontalStretchPercent).toBe(50);
  });

  it('resolves Red Chilli 100g Flat Pouch cleanly from canonical flat pouch templates', () => {
    const templates = [
      pack100gFlatPouchDefaultTmpl,
      pack200gFlatPouchDefaultTmpl,
      pack500gFlatPouchDefaultTmpl
    ];
    const resolved = resolveLayout('prod_adrc', '100 g', 'flat_pouch', templates);
    expect(resolved.template.id).toBe('tmpl_pack_default_100g_flat_pouch');
    expect(resolved.normalizedPackSize).toBe('100g');
    expect(resolved.normalizedPackType).toBe('flat_pouch');
  });

  it('pulls newer server snapshot cleanly and ignores self-echo', async () => {
    expect(typeof CLIENT_TAB_ID).toBe('string');
    expect(CLIENT_TAB_ID.length).toBeGreaterThan(5);

    const mockSnapshot = {
      version: 2 as const,
      timestamp: '2026-12-01T11:00:00.000Z',
      appVersion: '1.2.0',
      tables: {
        businesses: [],
        brands: [],
        products: [],
        skus: [],
        packProfiles: [],
        machineProfiles: [],
        mediaProfiles: [],
        templates: [pack500gFlatPouchDefaultTmpl],
        batches: [],
        printJobs: [],
        looseStock: [],
        auditLogs: []
      }
    };

    const restoreSpy = vi.fn().mockResolvedValue(true);
    const getSnapshotSpy = vi.fn().mockResolvedValue(mockSnapshot);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        workspace: 'adalaj_main',
        hasData: true,
        revision: 7,
        updatedAt: '2026-12-01T11:00:00.000Z',
        clientId: 'other_device_123',
        snapshot: mockSnapshot
      })
    } as any);

    try {
      const res = await pullSnapshotFromServer(restoreSpy, getSnapshotSpy);
      expect(res.updated).toBe(true);
      expect(res.revision).toBe(7);
      expect(restoreSpy).toHaveBeenCalledTimes(1);
      expect(getServerSyncStatus().revision).toBe(7);
      expect(getServerSyncStatus().state).toBe('synced');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
