type BackupStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;
export function backupKey(workspace: string, runId: string, id: string): string;
export function takeBackup(storage: BackupStorage, workspace: string, runId: string, id: string): string | null;
export function fileUnplacedBackups(storage: BackupStorage, previous: string): void;
