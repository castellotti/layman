import { describe, it, expect } from 'vitest';
import { SECTIONS, GROUP_ORDER } from './SettingsDrawer.js';

const labelsIn = (group: string) => SECTIONS.filter((s) => s.group === group).map((s) => s.label);

describe('Settings sections', () => {
  it('Connection: Harnesses, Multi-host sync, Models', () => {
    expect(labelsIn('Connection')).toEqual(['Harnesses', 'Multi-host sync', 'Models']);
  });
  it('Automation: what runs by itself', () => {
    expect(labelsIn('Automation')).toEqual(['Auto-explain', 'Auto-analysis', 'Auto-approve', 'Drift monitoring']);
  });
  it('Extensions: the optional integrations, Open WebUI among them', () => {
    expect(labelsIn('Extensions')).toEqual(['Glove', 'Styx', 'Silica', 'Open WebUI']);
  });
  it('keeps the section keys, and every section is in a listed group', () => {
    expect(SECTIONS.find((s) => s.label === 'Models')?.key).toBe('model');
    expect(SECTIONS.find((s) => s.label === 'Harnesses')?.key).toBe('harness');
    expect(SECTIONS.find((s) => s.label === 'Open WebUI')?.key).toBe('webui');
    expect(SECTIONS.find((s) => s.label === 'Silica')?.key).toBe('silica');
    for (const s of SECTIONS) expect(GROUP_ORDER).toContain(s.group);
  });
  it('"knowledge" and "OKF" find Silica', () => {
    const silica = SECTIONS.find((s) => s.key === 'silica')!;
    for (const q of ['knowledge', 'okf']) expect(silica.searchTerms.some((t) => t.toLowerCase().includes(q))).toBe(true);
  });
  it('the old name still finds Models', () => {
    const models = SECTIONS.find((s) => s.key === 'model')!;
    expect(models.searchTerms.some((t) => t.toLowerCase().includes('analysis'))).toBe(true);
  });
});
