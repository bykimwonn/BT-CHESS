import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { IdentityStorageCard } from '../../web/src/components/AdminSystemCards';

/**
 * The provider and the document store fail independently: Didit can be healthy
 * while every National ID upload is refused because the Supabase variables or
 * the fingerprint key are missing. An operator needs to see which one it is,
 * and must never see a secret on screen.
 */

const READY = {
  configured: true,
  host: 'xvuredrlstxzlsxfvota.supabase.co',
  bucket: 'national-id',
  hashSecret: true,
  missing: [],
  actions: ['Nothing to do: documents are written to the private bucket and the image is destroyed once a decision is recorded.'],
  rotationLocked: true,
};

describe('identity document storage card', () => {
  it('says the store is connected and names the bucket without printing a key', () => {
    const { container } = render(<IdentityStorageCard data={READY} />);
    expect(screen.getByTestId('identity-storage-verdict').textContent).toBe('ID document storage connected');
    expect(screen.getByText('bucket national-id')).toBeTruthy();
    expect(screen.getByText('xvuredrlstxzlsxfvota.supabase.co')).toBeTruthy();
    expect(screen.getByText('fingerprint key set')).toBeTruthy();
    // Nothing that looks like a credential may reach the DOM.
    expect(container.textContent).not.toMatch(/eyJ/);
    expect(container.textContent).not.toMatch(/sb_secret/);
  });

  it('lists exactly which variables are missing when uploads are refused', () => {
    render(<IdentityStorageCard data={{
      ...READY,
      configured: false,
      hashSecret: false,
      host: null,
      bucket: null,
      missing: ['SUPABASE_SERVICE_ROLE_KEY', 'ID_HASH_SECRET'],
      actions: ['Add the missing variables, then redeploy: SUPABASE_SERVICE_ROLE_KEY, ID_HASH_SECRET.'],
    }} />);
    expect(screen.getByTestId('identity-storage-verdict').textContent).toBe('ID document storage not configured');
    expect(screen.getByText('SUPABASE_SERVICE_ROLE_KEY, ID_HASH_SECRET')).toBeTruthy();
    expect(screen.getByText('fingerprint key missing')).toBeTruthy();
    expect(screen.getByText(/then redeploy/)).toBeTruthy();
  });

  it('renders nothing when the endpoint did not report storage state', () => {
    const { container } = render(<IdentityStorageCard data={undefined} />);
    expect(container.firstChild).toBeNull();
  });
});
