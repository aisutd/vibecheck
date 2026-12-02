# VibeCheck

VibeCheck is a VS Code extension that checks AI-generated applications for security issues. It uses OpenGrep and TruffleHog to scan source files, a fine-tuned Qwen 2.5 Coder model to suggest fixes, and ZAP to check a running web app.

## 1. Install the prerequisites

- Install **VS Code**, **Docker Desktop**, and **Python 3**.
- Start Docker Desktop and leave it running while using VibeCheck.
- For **Fix**, install and start **Ollama**.

## 2. Build the scanner images

Clone or download this repository. Open Mac Terminal or Windows PowerShell in the **repository root**, the folder containing `Dockerfile.scanner`, and run:

```sh
docker build -f Dockerfile.scanner -t vibecheck-scanner:dev .
docker build -f extension/zap/Dockerfile.zap -t vibecheck-zap:dev .
```

The first image is used by **Scan**. The second is used by the faster **Dynamic Scan** option. Build them once per device for this version.

## 3. Install the extension

1. Download the [VibeCheck VSIX](https://github.com/aisutd/vibecheck/releases/tag/CHIP_AND_DALE).
2. Open a regular VS Code window. Press `Cmd+Shift+P` on Mac or `Ctrl+Shift+P` on Windows.
3. Select **Extensions: Install from VSIX…** and choose the downloaded file.
4. Run **Developer: Reload Window** from the Command Palette.
5. In Settings, search for `@id:vibecheck.usePrebuiltZap` and enable **VibeCheck: Use Prebuilt Zap** to use the faster ZAP image built in step 2.

## 4. Set up the AI model for Fix

Download [vibecheck-v1.gguf](https://drive.google.com/file/d/1jz8NeGzkqas87xm_fLJTX1wEKhQIuFrL/view?usp=sharing). Place the supplied `Modelfile` beside it. If you only received the GGUF file, create a plain-text file named `Modelfile` with no `.txt` extension and add these lines:

```text
FROM ./vibecheck-v1.gguf
PARAMETER temperature 0.0
```

With Ollama running, open a terminal in the folder containing both files and run:

```sh
ollama create vibecheck -f Modelfile
ollama list
```

Check that `vibecheck` appears in the list. Keep Ollama running when using **Fix**.

## 5. Try VibeCheck

Open the [demo project folder](REPLACE_WITH_DEMO_LINK_OR_PATH) in regular VS Code. Trust the team-provided demo folder if prompted, then open **VibeCheck** from the sidebar.

1. **Scan** checks the open folder’s source files. The folder can contain ordinary source files.
2. **Fix** previews a patch. After Scan finishes, open `REPLACE_WITH_DEMO_FILE` from the findings and click **Fix**.
3. **Dynamic Scan** checks the running demo app. Open the demo folder that contains its own `Dockerfile` at the top level. The Dockerfile should declare the app port using `EXPOSE`. VibeCheck builds and starts the app when you click **Dynamic Scan**.

## Troubleshooting

- **Scan fails:** Run `docker info` to confirm Docker is responding. Run `docker image ls` and look for `vibecheck-scanner:dev`.
- **Dynamic Scan fails:** Check that VS Code opened the demo folder containing the `Dockerfile`. If **Use Prebuilt Zap** is enabled, check that `vibecheck-zap:dev` appears in `docker image ls`.
- **Fix fails:** Check that Ollama is running and `ollama list` shows `vibecheck`. Run **Scan** first and select a file with a reported finding.
