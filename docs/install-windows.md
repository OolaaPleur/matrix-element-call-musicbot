# Installing on Windows (PowerShell)

[← README](../README.md)

Linux is the recommended host for the bot (a server, VPS or home machine that runs 24/7); use Windows only if you have no Linux machine. Tested on Windows 11 Home with Docker Desktop (WSL 2) and Windows PowerShell 5.1.

Don't join the call from the same Windows PC the bot runs on: listening there can cause short audio stutters. Listen from another device.

## Prerequisites on Windows

In a normal (not administrator) PowerShell; each installer asks for administrator rights itself:

```powershell
winget install --id Git.Git -e
wsl --install --no-distribution
winget install --id Docker.DockerDesktop -e
```

Then **reboot**. `--no-distribution` installs only the WSL 2 platform that Docker Desktop needs, no Linux distribution; you never have to open WSL yourself. If Docker Desktop says *Virtual Machine Platform is not enabled* right after the install, you skipped the reboot.

Start Docker Desktop and wait for **Engine running**, then open a **new** PowerShell window, so `git` and `docker` are found. Docker Desktop has to run whenever the bot runs: enable Settings → General → *Start Docker Desktop when you sign in to your computer*.

## Install

What setup asks for: see [Install](../README.md#install) in the README.

```powershell
git clone https://github.com/OolaaPleur/matrix-element-call-musicbot
Set-Location .\matrix-element-call-musicbot

Copy-Item .\config\config.example.toml .\config\config.toml
notepad .\config\config.toml     # settings (optional, the defaults work)
                                 # e.g. [bot] scrobbler_events = true for the companion scrobbler

docker compose run --rm musicbot node src/setup.ts
docker compose up -d
docker compose logs -f
```

Then invite the bot to a room and type `!m help`. Updating and changing setup's answers work with the same commands as [on Linux](../README.md#linux).
