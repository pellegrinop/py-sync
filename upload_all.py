#!/usr/bin/env python3
import argparse
from concurrent.futures import ThreadPoolExecutor
import fnmatch
import ftplib
import json
import os
import posixpath
import sys
from pathlib import Path

from ftps import SessionReuseFTP_TLS

FTP_OPERATION_ERRORS = (OSError, ValueError) + ftplib.all_errors


def load_config(config_path, local_dir_override=None):
    try:
        with open(config_path, "r", encoding="utf-8") as config_file:
            config = json.load(config_file)
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"Could not load configuration '{config_path}': {error}") from error

    try:
        ftp_config = config["ftp"]
        directories = config["directories"]
        host = ftp_config["host"]
        port = int(ftp_config.get("port", 21))
        username = ftp_config["user"]
        password = ftp_config["password"]
        local_dir = Path(local_dir_override or directories["local"]).expanduser().resolve()
        remote_dir = directories["remote"]
        ignore_patterns = config.get("ignore", [])
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError(f"Invalid FTP or directory settings in '{config_path}'") from error

    if not isinstance(ignore_patterns, list) or not all(
        isinstance(pattern, str) for pattern in ignore_patterns
    ):
        raise ValueError("The 'ignore' setting must be a list of strings")
    if not local_dir.is_dir():
        raise ValueError(f"Local directory does not exist: {local_dir}")

    return host, port, username, password, local_dir, remote_dir, ignore_patterns


def is_ignored(relative_path, local_path, local_root, patterns):
    """Match root-anchored paths and unanchored names at any depth."""
    relative_path = relative_path.replace(os.sep, "/").strip("/")
    parts = relative_path.split("/") if relative_path else []
    absolute_path = str(local_path.resolve())

    for raw_pattern in patterns:
        pattern = raw_pattern.strip().replace("\\", "/")
        if not pattern:
            continue

        # Allow a configured absolute local path as well as root-relative patterns.
        if os.path.isabs(raw_pattern):
            try:
                if os.path.commonpath((absolute_path, raw_pattern)) == os.path.normpath(raw_pattern):
                    return True
            except ValueError:
                pass

        anchored = pattern.startswith("/")
        pattern = pattern.lstrip("/")
        if anchored:
            if fnmatch.fnmatchcase(relative_path, pattern):
                return True
            if relative_path == pattern.rstrip("/") or relative_path.startswith(pattern.rstrip("/") + "/"):
                return True
        elif "/" in pattern:
            if fnmatch.fnmatchcase(relative_path, pattern):
                return True
            if relative_path.startswith(pattern.rstrip("/") + "/"):
                return True
        elif any(fnmatch.fnmatchcase(part, pattern) for part in parts):
            return True

    return False


def remote_path(root, relative_path=""):
    path = root
    if relative_path:
        path = posixpath.join(root, *relative_path.split("/"))
    return posixpath.normpath(path or "/")


def ensure_remote_directory(ftp, directory):
    """Create a remote directory and its parents, safely handling spaces."""
    if any(character in directory for character in "\r\n\x00"):
        raise ValueError(f"Unsupported control character in remote path: {directory!r}")

    directory = posixpath.normpath(directory or ".")
    absolute = directory.startswith("/")
    ftp.cwd("/" if absolute else ".")
    for component in directory.strip("/").split("/"):
        if not component or component == ".":
            continue
        if component == "..":
            ftp.cwd(component)
            continue
        try:
            ftp.cwd(component)
        except ftplib.error_perm:
            ftp.mkd(component)
            ftp.cwd(component)


def upload_file(
    host, port, username, password, local_file, filename, target_dir
):
    ftp = None
    connected = False
    try:
        ftp = SessionReuseFTP_TLS()
        ftp.connect(host, port, timeout=30)
        connected = True
        ftp.login(username, password)
        ftp.prot_p()
        ftp.set_pasv(True)
        ftp.cwd(target_dir)
        with local_file.open("rb") as source:
            ftp.storbinary(f"STOR {filename}", source)
        return None
    except FTP_OPERATION_ERRORS as error:
        return error
    finally:
        if ftp is not None:
            if not connected:
                ftp.close()
            else:
                try:
                    ftp.quit()
                except ftplib.all_errors:
                    ftp.close()


def upload_tree(
    ftp, host, port, username, password, local_root, remote_root,
    ignore_patterns, dry_run=False, workers=4,
):
    uploaded = 0
    directories = 0
    failures = 0
    files_to_upload = []

    if not dry_run:
        try:
            ensure_remote_directory(ftp, remote_root)
        except FTP_OPERATION_ERRORS as error:
            print(f"ERROR creating {remote_root}: {error}", file=sys.stderr)
            return directories, uploaded, failures + 1

    for current_dir, child_dirs, filenames in os.walk(local_root, followlinks=False):
        current_path = Path(current_dir)
        relative_dir = current_path.relative_to(local_root).as_posix()
        if relative_dir == ".":
            relative_dir = ""

        child_dirs[:] = [
            name for name in child_dirs
            if not is_ignored(
                f"{relative_dir}/{name}" if relative_dir else name,
                current_path / name,
                local_root,
                ignore_patterns,
            )
        ]
        child_dirs.sort(key=str.casefold)
        filenames.sort(key=str.casefold)

        target_dir = remote_path(remote_root, relative_dir)
        if relative_dir:
            if dry_run:
                print(f"DIR  {relative_dir}/ -> {target_dir}")
            else:
                try:
                    ensure_remote_directory(ftp, target_dir)
                except FTP_OPERATION_ERRORS as error:
                    print(f"ERROR creating {target_dir}: {error}", file=sys.stderr)
                    failures += 1
                    child_dirs.clear()
                    continue
            directories += 1

        for filename in filenames:
            local_file = current_path / filename
            relative_file = f"{relative_dir}/{filename}" if relative_dir else filename
            if is_ignored(relative_file, local_file, local_root, ignore_patterns):
                continue
            if any(character in filename for character in "\r\n\x00"):
                print(f"ERROR unsupported control character in filename: {relative_file}", file=sys.stderr)
                failures += 1
                continue

            destination = remote_path(remote_root, relative_file)
            if dry_run:
                files_to_upload.append((relative_file, destination))
                continue

            files_to_upload.append((relative_file, local_file, filename, target_dir))

    if dry_run:
        for relative_file, destination in sorted(
            files_to_upload, key=lambda item: (item[0].casefold(), item[0])
        ):
            print(f"FILE {relative_file} -> {destination}")
        uploaded = len(files_to_upload)
    else:
        files_to_upload.sort(key=lambda item: (item[0].casefold(), item[0]))
        with ThreadPoolExecutor(max_workers=workers) as executor:
            results = executor.map(
                lambda item: upload_file(
                    host,
                    port,
                    username,
                    password,
                    item[1],
                    item[2],
                    item[3],
                ),
                files_to_upload,
            )
            for item, error in zip(files_to_upload, results):
                if error is None:
                    print(f"UPLOADED {item[0]}")
                    uploaded += 1
                else:
                    print(f"ERROR uploading {item[0]}: {error}", file=sys.stderr)
                    failures += 1

    return directories, uploaded, failures


def main():
    parser = argparse.ArgumentParser(
        description="Upload the configured local directory tree to its FTP destination."
    )
    parser.add_argument(
        "--config",
        default=str(Path(__file__).with_name("sync_config.json")),
        help="Path to sync_config.json (default: next to this script)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="List directories and files that would be uploaded without connecting",
    )
    parser.add_argument(
        "--local-dir",
        help="Override the local directory from sync_config.json",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=4,
        help="Number of parallel FTP uploads (default: 4)",
    )
    args = parser.parse_args()
    if args.workers < 1:
        parser.error("--workers must be at least 1")

    try:
        host, port, username, password, local_root, remote_root, ignore_patterns = load_config(
            args.config, args.local_dir
        )
        print(f"Local:  {local_root}")
        print(f"Remote: {host}:{port}{remote_root}")
        if ignore_patterns:
            print(f"Ignore patterns: {', '.join(ignore_patterns)}")

        if args.dry_run:
            ftp = None
        else:
            ftp = SessionReuseFTP_TLS()
            ftp.connect(host, port, timeout=30)
            ftp.login(username, password)
            ftp.prot_p()
            ftp.set_pasv(True)

        try:
            directories, files, failures = upload_tree(
                ftp,
                host,
                port,
                username,
                password,
                local_root,
                remote_root,
                ignore_patterns,
                args.dry_run,
                args.workers,
            )
        finally:
            if ftp is not None:
                try:
                    ftp.quit()
                except ftplib.all_errors:
                    ftp.close()

        mode = "Would upload" if args.dry_run else "Uploaded"
        print(f"{mode} {files} file(s); processed {directories} subdirectory(ies); {failures} error(s).")
        return 1 if failures else 0
    except FTP_OPERATION_ERRORS as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())