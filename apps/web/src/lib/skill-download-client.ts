import type { SkillDetail } from '$lib/types';

export type DownloadSkillOutcome = 'installed' | 'cancelled' | 'rate_limited' | 'archive' | 'unavailable' | 'exists' | 'failed';

interface DirectSkillFilesPayload {
  skillId: string;
  visibility: string;
  folderName: string;
  files: Array<{ path: string; content: string }>;
}

interface DownloadSkillOptions {
  skill: Pick<SkillDetail, 'id' | 'visibility' | 'slug' | 'name'>;
  archiveOnly?: boolean;
  signal: AbortSignal;
}

function validName(value: string): boolean {
  return Boolean(value) && value !== '.' && value !== '..' && !/[/\\\0]/.test(value);
}

// Validate the complete response before creating directories or replacing files.
function validBundle(payload: DirectSkillFilesPayload): boolean {
  if (typeof payload.folderName !== 'string' || !validName(payload.folderName) || !Array.isArray(payload.files)) return false;
  const seen = new Set<string>();
  const directories = new Set<string>();
  for (const file of payload.files) {
    if (typeof file?.path !== 'string' || typeof file.content !== 'string') return false;
    const path = file.path.normalize('NFC').toLowerCase();
    const parts = path.split('/');
    if (!parts.every(validName) || seen.has(path) || directories.has(path)) return false;
    if (path === 'skill.md' && !file.content.trim()) return false;
    seen.add(path);
    parts.pop();
    let parent = '';
    for (const part of parts) {
      parent = parent ? `${parent}/${part}` : part;
      if (seen.has(parent)) return false;
      directories.add(parent);
    }
  }
  return seen.has('skill.md');
}

async function writeSkillFilesToDirectory(
  dirHandle: FileSystemDirectoryHandle,
  folderName: string,
  files: DirectSkillFilesPayload['files'],
  signal: AbortSignal
): Promise<void> {
  const skillDir = await dirHandle.getDirectoryHandle(folderName, { create: true });

  for (const file of files) {
    signal.throwIfAborted();
    let targetDir: FileSystemDirectoryHandle = skillDir;
    const pathParts = file.path.split('/');
    const fileName = pathParts.pop();

    if (!fileName) throw new Error('Missing filename');

    for (const part of pathParts) {
      targetDir = await targetDir.getDirectoryHandle(part, { create: true });
    }

    const fileHandle = await targetDir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      signal.throwIfAborted();
      await writable.write(file.content);
      signal.throwIfAborted();
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
  }
}

async function saveArchive(response: Response, { skill, signal }: DownloadSkillOptions): Promise<DownloadSkillOutcome> {
  if (response.headers.get('Content-Type')?.split(';')[0] !== 'application/zip') return 'failed';
  const archive = await response.blob();
  if (!archive.size || await archive.slice(0, 4).text() !== 'PK\x03\x04') return 'failed';
  signal.throwIfAborted();
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(archive);
  anchor.download = skill.name.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase() + '.zip';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 30_000);
  }
  return 'archive';
}

export async function downloadSkill(options: DownloadSkillOptions): Promise<DownloadSkillOutcome> {
  const { skill, signal } = options;
  const picker = window as Window & {
    showDirectoryPicker?: (config: { mode: string; startIn: string }) => Promise<FileSystemDirectoryHandle>;
  };
  try {
    signal.throwIfAborted();
    const directory = !options.archiveOnly && picker.showDirectoryPicker
      ? await picker.showDirectoryPicker({ mode: 'readwrite', startIn: 'documents' }) : null;
    signal.throwIfAborted();
    const route = directory ? 'files' : 'download';
    const response = await fetch(`/api/skills/${encodeURIComponent(skill.slug)}/${route}`, {
      cache: 'no-store', signal, redirect: 'error',
      headers: directory ? {} : { 'X-SkillsCat-Target': `${skill.visibility}:${encodeURIComponent(skill.id)}` },
    });
    if (response.status === 429) return 'rate_limited';
    if ([401, 403, 404, 409, 412].includes(response.status)) return 'unavailable';
    if (!response.ok) return 'failed';
    if (!directory) return await saveArchive(response, options);

    const payload = await response.json() as DirectSkillFilesPayload;
    if (payload?.skillId !== skill.id || payload.visibility !== skill.visibility) return 'unavailable';
    if (!validBundle(payload)) return 'failed';
    signal.throwIfAborted();
    if (skill.visibility !== 'public') {
      // Don't merge private content into an existing project folder.
      try {
        await directory.getDirectoryHandle(payload.folderName);
        return 'exists';
      } catch (err) {
        if (!(err instanceof Error) || err.name !== 'NotFoundError') throw err;
      }
    }
    signal.throwIfAborted();
    await writeSkillFilesToDirectory(directory, payload.folderName, payload.files, signal);
    return 'installed';
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) return 'cancelled';
    // A denied or interrupted write must not trigger a second, unguarded download.
    return 'failed';
  }
}
