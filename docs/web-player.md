# Setting up the web player

[← README](../README.md#web-player)

Turn it on in `config/config.toml` (`[web]`, every setting is described in [`config.example.toml`](../config/config.example.toml)) and restart the bot:

```toml
[web]
enabled = true
public_url = "https://music.example.org"   # the address people open
```

The bot speaks plain HTTP and listens on `127.0.0.1:8095` only. To reach it from elsewhere, put a web server with a certificate in front, or use Tailscale, or open it to your home network only; all three are below. `public_url` only tells the bot which address to write into the link, it doesn't open anything by itself.

**With Docker** set `listen = "0.0.0.0"` (inside the container) and uncomment the `ports` lines in `docker-compose.yml`, which publish it on the machine's own `127.0.0.1` only. **Without Docker** leave `listen` as it is.

## Your own domain

[Caddy](https://caddyserver.com) (gets the certificate by itself):

```
music.example.org {
    reverse_proxy 127.0.0.1:8095 {
        flush_interval -1
    }
}
```

nginx, inside the `server { listen 443 ssl; … }` block of your site:

```nginx
location / {
    proxy_pass http://127.0.0.1:8095;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 100m;        # as large as web.upload_max_mb
    proxy_request_buffering off;
}
location /api/events {
    proxy_pass http://127.0.0.1:8095;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;              # the page's live updates
    proxy_read_timeout 1h;
}
```

The page also works under a path (`public_url = "https://example.org/music"`) if the web server strips it (Caddy `handle_path /music/*`, nginx `location /music/ { proxy_pass http://127.0.0.1:8095/; }`, and the same for `/music/api/events`). The token is in the part of the link after `#`, which browsers don't send, so it doesn't show up in the web server's logs.

## Tailscale

No domain, certificate or web server needed. On the machine the bot runs on:

```bash
tailscale serve --bg --https=10000 http://127.0.0.1:8095
```

```toml
public_url = "https://<machine>.<tailnet>.ts.net:10000"   # `tailscale serve status` shows it
```

Only devices in your tailnet can open the page then. For friends without Tailscale, `tailscale funnel --bg --https=10000 http://127.0.0.1:8095` opens the same address to the whole internet. Funnel works on ports 443, 8443 and 10000 only. `tailscale serve --https=10000 off` closes it again.

## Home network only

No HTTPS: the link, and with it the control of the music, can be read by others on that network. Don't forward this port to the internet.

```toml
listen = "0.0.0.0"
public_url = "http://192.168.1.50:8095"   # the address of the bot's machine
```

With Docker, publish the port as `"8095:8095"` instead of `"127.0.0.1:8095:8095"`. A firewall on the machine has to let port 8095 in.

## Uploads

Uploads (`uploads = true`) take the audio formats of [your own music](../README.md#your-own-music), are checked with ffprobe, never overwrite anything, and appear in the library as the folder "Uploads", in the chat too. The page can't delete them: remove files from `data/uploads/` yourself (with Docker: in the `musicbot_data` volume).
