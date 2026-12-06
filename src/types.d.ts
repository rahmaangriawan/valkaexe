declare module "ssh2-sftp-client" {
  export default class SftpClient {
    connect(options: Record<string, any>): Promise<void>;
    cwd(): Promise<string>;
    list(remotePath: string): Promise<Array<{ name: string; type: string; size: number }>>;
    exists(remotePath: string): Promise<false | "d" | "-" | "l">;
    mkdir(remotePath: string, recursive?: boolean): Promise<string>;
    fastPut(localPath: string, remotePath: string): Promise<string>;
    delete(remotePath: string, noErrorOK?: boolean): Promise<string>;
    rmdir(remotePath: string, recursive?: boolean): Promise<string>;
    end(): Promise<boolean>;
  }
}
