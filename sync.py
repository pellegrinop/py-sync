from watchdog.observers import Observer
from watchdog.events import FileModifiedEvent, FileSystemEventHandler
import ftplib
import time
import os
import posixpath
import argparse
import difflib
import json
import fnmatch
import re
import ssl

from ftps import SessionReuseFTP_TLS

def load_config(config_path="sync_config.json"):
    """Load configuration from external JSON file"""
    try:
        with open(config_path, 'r') as f:
            config = json.load(f)
        return config
    except FileNotFoundError:
        print(f"❌ Configuration file '{config_path}' not found!")
        print("Please create a config.json file with your FTP settings.")
        print("See documentation in the script for the required format.")
        exit(1)
    except json.JSONDecodeError as e:
        print(f"❌ Error parsing configuration file: {e}")
        exit(1)

# Load configuration
CONFIG = load_config()
FTP_HOST = CONFIG['ftp']['host']
FTP_PORT = CONFIG['ftp']['port']
FTP_USER = CONFIG['ftp']['user']
FTP_PASS = CONFIG['ftp']['password']
REMOTE_DIR = CONFIG['directories']['remote']
LOCAL_DIR = CONFIG['directories']['local']

# Load ignore patterns from config
IGNORE_PATTERNS = []
cfg_ignore = CONFIG['ignore'] if 'ignore' in CONFIG else []
if isinstance(cfg_ignore, list):
    IGNORE_PATTERNS.extend([p.strip() for p in cfg_ignore if p.strip()])

if IGNORE_PATTERNS:
    print(f"Loaded ignore patterns: {IGNORE_PATTERNS}")


DEFAULT_IDLE_TIMEOUT = 60
FTP_OPERATION_ERRORS = ftplib.all_errors + (ValueError,)


def connect_ftp(timeout=30):
    ftp = SessionReuseFTP_TLS(context=ssl.create_default_context())
    try:
        ftp.connect(FTP_HOST, int(FTP_PORT), timeout=timeout)
        ftp.login(FTP_USER, FTP_PASS)
        ftp.prot_p()
        ftp.set_pasv(True)
    except FTP_OPERATION_ERRORS:
        ftp.close()
        raise
    return ftp


def close_ftp(ftp):
    try:
        ftp.quit()
    except ftplib.all_errors:
        ftp.close()


def test_ftp_connection(timeout=15):
    """Test FTP credentials and access to the remote directory."""
    ftp = None
    try:
        ftp = connect_ftp(timeout=timeout)
        ftp.cwd(REMOTE_DIR)
    except TimeoutError:
        print(f"❌ FTP connection timed out after {timeout} seconds when contacting {FTP_HOST}:{FTP_PORT}")
        exit(1)
    except FTP_OPERATION_ERRORS as error:
        print(f"❌ FTP connection test failed: {error}")
        exit(1)
    finally:
        if ftp is not None:
            close_ftp(ftp)
    print(f"✅ FTP connection to {FTP_HOST}:{FTP_PORT} OK. Remote dir: {REMOTE_DIR}")

class FTPUploader(FileSystemEventHandler):
    def __init__(self, check_conflicts=False, idle_timeout=DEFAULT_IDLE_TIMEOUT):
        self.check_conflicts = check_conflicts
        self.session_overrides = {}  # Track files we've chosen to always override this session
        self.idle_timeout = idle_timeout
        self.last_used = None
        self._ftp = None
        self._login_dir = None

    def close(self):
        ftp, self._ftp = self._ftp, None
        self.last_used = None
        if ftp is not None:
            close_ftp(ftp)

    def _get_connection(self):
        if self._ftp is not None:
            if time.monotonic() - self.last_used > self.idle_timeout:
                self.close()
            else:
                try:
                    self._ftp.voidcmd("NOOP")
                except ftplib.all_errors:
                    self.close()
        if self._ftp is None:
            self._ftp = connect_ftp()
            self._login_dir = self._ftp.pwd()
        return self._ftp

    def _run_ftp(self, operation, *args):
        for attempt in range(2):
            try:
                result = operation(self._get_connection(), *args)
            except FileNotFoundError:
                self.last_used = time.monotonic()
                raise
            except FTP_OPERATION_ERRORS:
                self.close()
                if attempt == 1:
                    raise
            else:
                self.last_used = time.monotonic()
                return result

    def _remote_path(self, path):
        return posixpath.join(self._login_dir, path)

    def _make_dirs(self, ftp, path):
        target = "/" if path.startswith("/") else self._login_dir
        for component in path.split("/"):
            if not component or component == ".":
                continue
            target = posixpath.join(target, component)
            if component == "..":
                continue
            try:
                ftp.mkd(target)
            except ftplib.error_perm:
                ftp.cwd(target)

    def _listed_directories(self, ftp):
        directories = set()

        def add_directory(line):
            # MLSD can report the target type of a symlink. Only trust Unix LIST directory entries.
            match = re.fullmatch(
                r"d[rwxstST-]{9}[+@.]?\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+ (.+)",
                line,
            )
            if match:
                directories.add(match.group(1))

        ftp.retrlines("LIST", add_directory)
        return directories

    def _delete_tree(self, ftp, path):
        directory = posixpath.normpath(self._remote_path(path))
        if directory == "/":
            return
        parent = "/"
        for component in directory.strip("/").split("/"):
            ftp.cwd(parent)
            if component not in self._listed_directories(ftp):
                return
            parent = posixpath.join(parent, component)
        self._delete_listed_directory(ftp, directory)

    def _delete_listed_directory(self, ftp, directory):
        ftp.cwd(directory)
        try:
            entries = ftp.nlst()
        except ftplib.error_perm as error:
            if not str(error).startswith("550"):
                raise
            entries = []
        directories = self._listed_directories(ftp) if entries else set()
        for entry in entries:
            name = posixpath.basename(entry.rstrip("/"))
            if not name or name in (".", ".."):
                continue
            child = posixpath.join(directory, name)
            try:
                ftp.delete(child)
            except ftplib.error_perm:
                if name not in directories:
                    raise
                self._delete_listed_directory(ftp, child)
        ftp.cwd(posixpath.dirname(directory))
        ftp.rmd(directory)

    def _delete_file(self, ftp, path):
        ftp.delete(self._remote_path(path))

    def _move(self, ftp, source, destination, upload_if_missing=False):
        self._make_dirs(ftp, posixpath.dirname(destination))
        try:
            ftp.rename(self._remote_path(source), self._remote_path(destination))
        except ftplib.error_perm as error:
            if not upload_if_missing or not str(error).startswith("550 "):
                raise
            parent, filename = posixpath.split(source)
            if self._rename_source_exists(ftp, parent, filename):
                raise
            return False
        return True

    def _rename_source_exists(self, ftp, parent, filename):
        try:
            ftp.cwd(self._remote_path(parent))
        except ftplib.error_perm as error:
            if not str(error).startswith("550 "):
                raise
            ancestor, directory = posixpath.split(posixpath.normpath(parent))
            if directory in ("", ".", "..") or self._rename_source_exists(ftp, ancestor, directory):
                raise
            return False
        return self._listed_file_exists(ftp, filename)

    def _file_exists(self, ftp, remote_path, filename):
        ftp.cwd(self._remote_path(remote_path))
        return self._listed_file_exists(ftp, filename)

    def _listed_file_exists(self, ftp, filename):
        return any(posixpath.basename(entry) == filename for entry in ftp.nlst())

    def _run_remote_change(self, operation, *paths):
        try:
            return self._run_ftp(operation, *paths)
        except FTP_OPERATION_ERRORS as error:
            print(f"❌ FTP operation failed for {' → '.join(paths)}: {error}")

    def get_remote_paths(self, local_path):
        """Helper to get remote path and filename"""
        rel_path = os.path.relpath(local_path, LOCAL_DIR)
        rel_dir = os.path.dirname(rel_path)
        if rel_dir:
            remote_dir = os.path.join(REMOTE_DIR, rel_dir).replace("\\", "/")
        else:
            remote_dir = REMOTE_DIR.rstrip("/") or REMOTE_DIR
        
        filename = os.path.basename(local_path)
        remote_full_path = os.path.join(REMOTE_DIR, rel_path).replace("\\", "/")
        return remote_dir, filename, remote_full_path, rel_path

    def is_ignored(self, rel_path, filename, abs_path):
        """Return True if the path or filename matches any ignore pattern."""
        if not IGNORE_PATTERNS:
            return False

        rel_path_unified = rel_path.replace('\\', '/').replace(os.sep, '/').strip('/')
        path_parts = rel_path_unified.split('/') if rel_path_unified else []

        for raw_pattern in IGNORE_PATTERNS:
            if not raw_pattern:
                continue
            pattern = raw_pattern.strip().replace('\\', '/')
            if not pattern:
                continue

            anchored = pattern.startswith('/')
            pattern = pattern.strip('/')
            if not pattern:
                continue

            pattern_parts = pattern.split('/')
            if len(pattern_parts) == 1 and not anchored:
                if any(fnmatch.fnmatchcase(part, pattern) for part in path_parts):
                    return True
                continue

            # A leading slash anchors the pattern at the sync root. Without
            # one, a path pattern may match at any directory depth.
            starts = (0,) if anchored else range(len(path_parts))
            for start in starts:
                for end in range(start + 1, len(path_parts) + 1):
                    candidate = '/'.join(path_parts[start:end])
                    if fnmatch.fnmatchcase(candidate, pattern):
                        return True

        return False
    
    def remote_file_exists(self, remote_path, filename):
        """Check if remote file exists"""
        try:
            return self._run_ftp(self._file_exists, remote_path, filename)
        except FTP_OPERATION_ERRORS:
            return False
    
    def files_are_identical(self, local_path, remote_temp_path):
        """Compare two files to check if they are identical"""
        try:
            with open(local_path, 'rb') as f1, open(remote_temp_path, 'rb') as f2:
                return f1.read() == f2.read()
        except Exception as e:
            print(f"Error comparing files: {e}")
            return False
    
    def download_remote_file(self, remote_path, filename, local_file_path):
        """Download remote file content for comparison"""
        # Create a temporary filename in the same directory as the local file
        local_dir = os.path.dirname(local_file_path)
        name, ext = os.path.splitext(filename)
        temp_filename = f"{name}_remote_temp{ext}"
        temp_path = os.path.join(local_dir, temp_filename)
        
        def download(ftp):
            ftp.cwd(self._remote_path(remote_path))
            with open(temp_path, "wb") as target:
                ftp.retrbinary(f"RETR {filename}", target.write)

        try:
            self._run_ftp(download)
        except FTP_OPERATION_ERRORS:
            if os.path.exists(temp_path):
                os.unlink(temp_path)
            return None
        return temp_path
    
    def show_file_diff(self, local_path, remote_temp_path, filename):
        """Show differences between local and remote files"""
        try:
            with open(local_path, 'r', encoding='utf-8') as f:
                local_content = f.readlines()
        except UnicodeDecodeError:
            print(f"Cannot show diff for binary file: {filename}")
            return
        
        try:
            with open(remote_temp_path, 'r', encoding='utf-8') as f:
                remote_content = f.readlines()
        except UnicodeDecodeError:
            print(f"Cannot show diff for binary file: {filename}")
            return
        
        print(f"\n=== DIFFERENCES for {filename} ===")
        diff = difflib.unified_diff(
            remote_content, local_content,
            fromfile=f"Remote: {filename}",
            tofile=f"Local: {filename}",
            lineterm=''
        )
        
        diff_lines = list(diff)
        if not diff_lines:
            print("Files are identical in content.")
        else:
            for line in diff_lines:
                print(line)
        print("=" * 50)
    
    def resolve_conflict(self, local_path, remote_path, filename):
        """Handle file conflict resolution with session-based override tracking"""
        print(f"\n🔄 CONFLICT DETECTED for {filename}")
        
        # Download remote file for comparison
        remote_temp_path = self.download_remote_file(remote_path, filename, local_path)
        if remote_temp_path:
            self.show_file_diff(local_path, remote_temp_path, filename)
        
        while True:
            print(f"\nChoose action for {filename}:")
            print("1. Override remote file (upload local) - remember for session")
            print("2. Override local file (download remote)")
            print("3. Cancel and handle manually")
            print("4. Download a copy (save remote as *_remote.*)")
            
            choice = input("Enter choice (1/2/3/4): ").strip()
            
            if choice == "1":
                # Upload local file and remember this choice for the session
                self.session_overrides[filename] = True
                print(f"📝 Will always override {filename} for this session")
                if remote_temp_path:
                    os.unlink(remote_temp_path)
                return "upload"
            elif choice == "2":
                # Download remote file
                if remote_temp_path:
                    # Replace local file with remote content
                    os.replace(remote_temp_path, local_path)
                    print(f"✅ Local file updated with remote content: {filename}")
                return "download"
            elif choice == "3":
                # Cancel
                if remote_temp_path:
                    os.unlink(remote_temp_path)
                print(f"⏭️  Skipping {filename} - handle manually")
                return "cancel"
            elif choice == "4":
                # Download copy with _remote suffix
                if remote_temp_path:
                    # Create filename with _remote suffix while preserving extension
                    name, ext = os.path.splitext(filename)
                    remote_copy_name = f"{name}_remote{ext}"
                    local_dir = os.path.dirname(local_path)
                    remote_copy_path = os.path.join(local_dir, remote_copy_name)
                    
                    # Copy the remote file to the new location
                    os.replace(remote_temp_path, remote_copy_path)
                    print(f"📥 Remote copy saved as: {remote_copy_name}")
                return "copy"
            else:
                print("Invalid choice. Please enter 1, 2, 3, or 4.")

    def on_created(self, event):
        remote_dir, filename, remote_full, rel = self.get_remote_paths(event.src_path)
        if self.is_ignored(rel, filename, event.src_path):
            return
        
        if event.is_directory:
            print(f"📁 Creating remote directory: {remote_full}")
            self._run_remote_change(self._make_dirs, remote_full)
        else:
            self.on_modified(event)

    def on_deleted(self, event):
        remote_dir, filename, remote_full, rel = self.get_remote_paths(event.src_path)
        # Filter out temporary files and ignored patterns
        if "_remote_temp" in filename or self.is_ignored(rel, filename, event.src_path):
            return
            
        if event.is_directory:
            print(f"🗑️  Deleting remote directory: {remote_full}")
            self._run_remote_change(self._delete_tree, remote_full)
        else:
            print(f"🗑️  Deleting remote file: {remote_full}")
            self._run_remote_change(self._delete_file, remote_full)

    def on_moved(self, event):
        remote_dir_src, file_src, remote_full_src, rel_src = self.get_remote_paths(event.src_path)
        if not event.is_directory and "_remote_temp" in file_src:
            return
        remote_dir_dest, file_dest, remote_full_dest, rel_dest = self.get_remote_paths(event.dest_path)
        
        src_ignored = self.is_ignored(rel_src, file_src, event.src_path)
        dest_ignored = self.is_ignored(rel_dest, file_dest, event.dest_path)
        
        if src_ignored and dest_ignored:
            return
            
        if src_ignored and not dest_ignored:
            # Creation at dest
            if event.is_directory:
                self._run_remote_change(self._make_dirs, remote_full_dest)
            else:
                # We need to trigger an upload for the new path
                self.on_modified(FileModifiedEvent(event.dest_path))
            return

        if not src_ignored and dest_ignored:
            # Deletion at src
            if event.is_directory:
                self._run_remote_change(self._delete_tree, remote_full_src)
            else:
                self._run_remote_change(self._delete_file, remote_full_src)
            return
            
        # Both not ignored: move
        print(f"🚚 Moving remote: {remote_full_src} -> {remote_full_dest}")
        move = self._move_file if not event.is_directory else self._move
        if self._run_remote_change(move, remote_full_src, remote_full_dest) is False:
            if not event.is_synthetic or self._run_remote_change(
                self._file_exists, remote_dir_dest, file_dest
            ) is False:
                self.on_modified(FileModifiedEvent(event.dest_path))

    def _move_file(self, ftp, source, destination):
        return self._move(ftp, source, destination, upload_if_missing=True)

    def _upload(self, ftp, remote_dir, filename, source, create_dir=False):
        if create_dir:
            self._make_dirs(ftp, remote_dir)
        ftp.cwd(self._remote_path(remote_dir))
        source.seek(0)
        ftp.storbinary(f"STOR {filename}", source)

    def _upload_local_file(self, local_path, remote_path, filename):
        with open(local_path, "rb") as source:
            try:
                self._run_ftp(self._upload, remote_path, filename, source)
            except FileNotFoundError:
                raise
            except FTP_OPERATION_ERRORS:
                if not os.path.exists(local_path):
                    return
                print(f"Upload failed, creating directory and retrying...")
                self._run_ftp(self._upload, remote_path, filename, source, True)
                print(f"✅ Successfully uploaded after creating directory: {filename}")
            else:
                print(f"✅ Successfully uploaded: {filename}")

    def on_modified(self, event):
        if event.is_directory:
            return

        # Skip temporary files created by our own conflict resolution
        filename = os.path.basename(event.src_path)
        if "_remote_temp" in filename:
            return

        remote_path, filename, remote_full, rel_path = self.get_remote_paths(event.src_path)

        # If the path matches ignore patterns, skip processing
        if self.is_ignored(rel_path, filename, event.src_path):
            print(f"Skipping ignored path: {rel_path}")
            return

        if not os.path.exists(event.src_path):
            return

        print(f"Processing: {rel_path} → {remote_path}/{filename}")

        # Check for conflicts if enabled
        if self.check_conflicts:
            # Check if we've already decided to always override this file this session
            if filename in self.session_overrides:
                print(f"🔄 Auto-overriding {filename} (session choice)")
                # Continue to upload section
            elif self.remote_file_exists(remote_path, filename):
                # Remote file exists, check if content is different
                print(f"📁 Remote file exists. Downloading to check for differences...")
                remote_temp_path = self.download_remote_file(remote_path, filename, event.src_path)
                if remote_temp_path:
                    # Compare files to see if they're actually different
                    if self.files_are_identical(event.src_path, remote_temp_path):
                        print(f"✅ Files are identical, no conflict. Skipping upload for: {filename}")
                        os.unlink(remote_temp_path)
                        return
                    else:
                        # Files are different, trigger conflict resolution
                        print(f"🔄 Files differ. Resolving conflict...")
                        os.unlink(remote_temp_path)  # Clean up temp file
                        action = self.resolve_conflict(event.src_path, remote_path, filename)
                        if action == "cancel":
                            return
                        elif action == "download":
                            # File was already downloaded in resolve_conflict
                            return
                        elif action == "copy":
                            # Remote copy was saved, now proceed with upload of local file
                            print(f"Remote copy saved. Now uploading local version...")
                            # Continue to upload section
                else:
                    print(f"Failed to download remote file for comparison. Proceeding with upload...")
            else:
                print(f"No remote file found. Proceeding with upload...")

        # Proceed with upload (either no conflict check, no remote file, or user chose to upload)
        print(f"Uploading: {filename}")
        
        try:
            self._upload_local_file(event.src_path, remote_path, filename)
        except FileNotFoundError:
            return
        except FTP_OPERATION_ERRORS as error:
            print(f"❌ Failed to upload {filename}: {error}")

if __name__ == "__main__":
    # Parse command line arguments
    parser = argparse.ArgumentParser(description='FTP File Sync with Conflict Resolution')
    parser.add_argument('--check-conflicts', '-c', action='store_true',
                       help='Enable conflict resolution mode. When enabled, checks if remote files exist and shows differences before uploading.')
    parser.add_argument('--idle-timeout', type=float, default=DEFAULT_IDLE_TIMEOUT,
                       help='Reconnect on the next operation after this many idle seconds (default: %(default)s).')
    args = parser.parse_args()
    
    test_ftp_connection()
    
    event_handler = FTPUploader(check_conflicts=args.check_conflicts, idle_timeout=args.idle_timeout)
    observer = Observer()
    observer.schedule(event_handler, LOCAL_DIR, recursive=True)
    observer.start()

    try:
        if args.check_conflicts:
            print("🔍 FTP sync started with conflict resolution enabled. Press Ctrl+C to stop.")
            print("   When conflicts are detected, you'll be prompted to resolve them.")
        else:
            print("📁 FTP sync started (standard mode). Press Ctrl+C to stop.")
            print("   Use --check-conflicts to enable conflict resolution.")

        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            observer.stop()
            observer.join()
        finally:
            event_handler.close()
