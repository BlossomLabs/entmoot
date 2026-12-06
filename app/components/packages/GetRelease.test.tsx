import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReleaseFile } from '../../lib/release';

const downloadFile = vi.fn();
vi.mock('../../lib/release', async (orig) => ({ ...(await orig<typeof import('../../lib/release')>()), downloadFile: (...a: unknown[]) => downloadFile(...a) }));

const { default: GetRelease } = await import('./GetRelease');

const NAME = 'v3-0-29.prysm.dnp.dappnode.blossomlabs.eth';
const files: ReleaseFile[] = [
  { name: 'docker-compose.yml', size: 1200, cid: 'bafkcompose' },
  { name: 'prysm.dnp.dappnode.eth_3.0.29_linux-amd64.txz', size: 150_000_000, cid: 'bafyimage' },
];

/** A downloadFile stand-in that reports progress, then waits until aborted or finished by the test. */
function pendingDownload() {
  const calls: { signal: AbortSignal; progress: (d: number, t: number) => void; finish: () => void }[] = [];
  downloadFile.mockImplementation((_cid: string, _name: string, progress: (d: number, t: number) => void, signal: AbortSignal) => {
    return new Promise<void>((resolve, reject) => {
      calls.push({ signal, progress, finish: resolve });
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  });
  return calls;
}

beforeEach(() => {
  downloadFile.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('GetRelease', () => {
  it('shows the CLI command with a copy button and a coming-soon note', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    expect(screen.getByText(`npx entmoot pull ${NAME}`)).toBeInTheDocument();
    expect(screen.getByText(/coming soon/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(writeText).toHaveBeenCalledWith(`npx entmoot pull ${NAME}`);
    expect(await screen.findByText('Copied')).toBeInTheDocument();
  });

  it('lists every file with its size and a Download button', () => {
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    expect(screen.getByRole('button', { name: 'Download docker-compose.yml' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download prysm.dnp.dappnode.eth_3.0.29_linux-amd64.txz' })).toBeInTheDocument();
    expect(screen.getByText('1.2 kB')).toBeInTheDocument();
    expect(screen.getByText('150 MB')).toBeInTheDocument();
  });

  it('recommends the CLI next to Docker image files', () => {
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    const image = screen.getByTestId('file-prysm.dnp.dappnode.eth_3.0.29_linux-amd64.txz');
    expect(image).toHaveTextContent(/Docker image/);
    expect(image).toHaveTextContent(`npx entmoot pull ${NAME}`);
    expect(screen.getByTestId('file-docker-compose.yml')).not.toHaveTextContent('npx entmoot pull');
  });

  it('downloads one file with progress, and Cancel aborts it', async () => {
    const calls = pendingDownload();
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download docker-compose.yml' }));
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0][0]).toBe('bafkcompose');
    expect(downloadFile.mock.calls[0][1]).toBe('docker-compose.yml');
    act(() => calls[0].progress(600, 1200));
    const bar = screen.getByRole('progressbar', { name: 'docker-compose.yml download' });
    expect(bar).toHaveAttribute('value', '600');
    expect(bar).toHaveAttribute('max', '1200');
    expect(screen.getByText('50%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel download of docker-compose.yml' }));
    expect(calls[0].signal.aborted).toBe(true);
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download docker-compose.yml' })).toBeInTheDocument();
  });

  it('shows Cancelling… at once, and a late end of a cancelled run never overwrites a newer run', async () => {
    // runs that ignore abort, so the test decides when each one ends
    const runs: { signal: AbortSignal; progress: (d: number, t: number) => void; reject: (e: unknown) => void }[] = [];
    downloadFile.mockImplementation((_c: string, _n: string, progress: (d: number, t: number) => void, signal: AbortSignal) => {
      return new Promise<void>((_, reject) => runs.push({ signal, progress, reject }));
    });
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download docker-compose.yml' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel download of docker-compose.yml' }));
    expect(runs[0].signal.aborted).toBe(true);
    expect(screen.getByText('Cancelling…')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Download docker-compose.yml' }));
    act(() => runs[1].progress(300, 1200));
    // the first run reports late, then fails late
    act(() => runs[0].progress(900, 1200));
    await act(async () => runs[0].reject(new Error('late failure')));
    const bar = screen.getByRole('progressbar', { name: 'docker-compose.yml download' });
    expect(bar).toHaveAttribute('value', '300');
    expect(screen.queryByText(/late failure/)).toBeNull();
    expect(screen.queryByText('Cancelled')).toBeNull();
  });

  it('says when a file is saved, and when a download fails', async () => {
    const calls = pendingDownload();
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download docker-compose.yml' }));
    await act(async () => calls[0].finish());
    expect(await screen.findByText('Saved, checked against its IPFS address')).toBeInTheDocument();

    downloadFile.mockRejectedValueOnce(new Error('block bafy does not match its CID'));
    fireEvent.click(screen.getByRole('button', { name: 'Download prysm.dnp.dappnode.eth_3.0.29_linux-amd64.txz' }));
    expect(await screen.findByText(/Download failed: block bafy does not match its CID/)).toBeInTheDocument();
  });

  it('aborts running downloads when it unmounts', async () => {
    const calls = pendingDownload();
    const { unmount } = render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={files} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download docker-compose.yml' }));
    unmount();
    await waitFor(() => expect(calls[0].signal.aborted).toBe(true));
  });

  it('has no Download buttons until the files are checked', () => {
    render(<GetRelease ensName={NAME} title="prysm 3.0.29" files={undefined} />);
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
    expect(screen.getByText(`npx entmoot pull ${NAME}`)).toBeInTheDocument();
  });
});
