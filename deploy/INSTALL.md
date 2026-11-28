# Installing Kapal on a fresh machine

Run the sudo commands in a normal terminal (Claude Code's `!` prefix has no tty for the password prompt).

## Prerequisites (outside this repo)
- Node 24 at `/usr/local/bin/node` (the systemd unit hardcodes this path).
- Apache 2.4 with `mod_php`, and MediaWiki at `/var/lib/mediawiki` (symlinked from `/var/www/html/mediawiki`) with its database restored.
- The basic-auth block for `<Directory /var/www/>` in `/etc/apache2/apache2.conf` (`AuthUserFile /home/scanlom/.htpasswd`). Kapal does not use it, but it is what makes the localhost wiki vhost necessary.
- Cloudflare DNS/proxy for scanlom.net (terminates HTTPS, forwards to Apache on port 80).
- A MediaWiki bot password (Special:BotPasswords). It lives in the wiki DB: restored with the DB, otherwise recreate and update `.env`.

## Not in git (restore from Dropbox / password manager)
- `.env` (`chmod 600`, no inline comments on value lines). Variables: `PORT=3939`, `PUBLIC_URL=https://scanlom.net`, `OAUTH_LOGIN_PASSWORD` (chosen at first setup), `TOKEN_STORE_PATH=./data/oauth.json`, `WIKI_API_URL=http://127.0.0.1:8765/mediawiki/api.php`, `WIKI_BOT_USER` (form `User@botname`), `WIKI_BOT_PASSWORD`. Optional: `TRUST_PROXY` (default 2).
- `data/` is disposable (OAuth clients/tokens). If lost, sign in again; you may need to remove and re-add the connector.

## Install

```
cd ~/typescript/Kapal && npm install && npm run build && mkdir -p data

sudo a2enmod proxy proxy_http
sudo cp deploy/kapal-wiki.conf /etc/apache2/sites-available/
sudo cp deploy/kapal-proxy.conf /etc/apache2/conf-available/
sudo a2ensite kapal-wiki && sudo a2enconf kapal-proxy
sudo apache2ctl configtest && sudo systemctl restart apache2

sudo cp deploy/kapal.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now kapal
```

Editing files in `deploy/` changes nothing until you re-copy them to `/etc/` and reload Apache / restart the service.

## Check

```
curl -s 'http://127.0.0.1:8765/mediawiki/api.php?action=query&meta=siteinfo&format=json' | head -c 200
curl -si -X POST https://scanlom.net/Kapal | head -5      # expect 401 + WWW-Authenticate
curl -s https://scanlom.net/.well-known/oauth-protected-resource/Kapal
curl -sI https://scanlom.net/mediawiki/api.php | head -1  # expect 401 (basic auth still on)
systemctl status kapal --no-pager
```

## Uninstall

```
sudo a2dissite kapal-wiki && sudo a2disconf kapal-proxy && sudo systemctl reload apache2
sudo systemctl disable --now kapal && sudo rm /etc/systemd/system/kapal.service
```
