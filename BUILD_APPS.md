# Générer les applications Windows (.exe), macOS (.dmg) et Android (.apk)

Ce projet contient tout ce qu'il faut pour compiler automatiquement **3 vraies applications autonomes** (100 % hors-ligne pour les horaires, sans aucune fenêtre Terminal) grâce à **GitHub Actions** (gratuit) :

- **Windows** : `Grand Montreal Live Setup 1.0.0.exe` (installateur) + version portable `.exe`
- **macOS** : `Grand Montreal Live-1.0.0-arm64.dmg` (Apple Silicon) et Intel
- **Android** : `Grand-Montreal-Live.apk` (installable directement sur téléphone Android)

## Étapes (5 minutes, rien à installer sur ton Mac)

1. Crée un nouveau dépôt (public ou privé) sur [github.com/new](https://github.com/new), par exemple `grand-montreal-live`.
2. Dans le **Terminal** de ton Mac, exécute :

```bash
cd "/Volumes/Miranda/Shared with Antigravity/grand-montreal-live"
git init -b main
git add .
git commit -m "Grand Montreal Live - Electron + Android APK"
git remote add origin https://github.com/<TON_UTILISATEUR>/grand-montreal-live.git
git push -u origin main
```

3. Ouvre l'onglet **Actions** de ton dépôt sur GitHub : le workflow **« Build Windows EXE, macOS DMG & Android APK »** démarre automatiquement (~5–8 minutes).
4. Une fois terminé (3 coches vertes), descends dans **Artifacts** en bas de la page du workflow et télécharge :
   - `Grand-Montreal-Live-Windows-EXE`
   - `Grand-Montreal-Live-macOS-DMG`
   - `Grand-Montreal-Live-Android-APK`
