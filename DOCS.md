# Documentation

## How It Works

1. Extension scans all video thumbnails in your YouTube feed
2. Sends title + channel to our ML API (`/predict/batch`) for classification
3. Non-constructive videos are dimmed in the feed
4. When you click a video, it checks cache first (instant)
5. If not cached, sends full metadata to ML API (`/predict`)
6. Blocks or allows based on ML prediction (99.4% accuracy)
7. Learns the channel for future — no repeat API calls

## Allowed Categories
- Education (tutorials, courses, lectures)
- Music (lofi, classical, artists)
- News & Politics
- Science & Technology

## Blocked Categories
- Gaming
- Entertainment & Vlogs
- Comedy & Pranks
- Clickbait & Gossip
- All YouTube Shorts

## Troubleshooting

**Extension not working?**
- Check it's enabled at `chrome://extensions/`
- Make sure toggle is ON in popup
- Refresh YouTube page

**Videos not being classified?**
- Check if the ML server is running: visit `http://161.118.170.116:8080/health`
- You should see: `{"model_loaded": true, "status": "ok"}`
- If not, the server may need a restart
