Third-party code that SprayWall loads as it is (nothing here is edited).

jsQR.js            jsQR 1.4.0, a QR code reader by Cosmo Wolfe (https://github.com/cozmo/jsQR), Apache License 2.0.
                   Used only to READ a QR code from the camera or a photo (ui/qr.js loads it when "Scan a QR code" is opened).
                   Downloaded from https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js
                   SHA-256 BC40C8A15196236B2314DB0856F72CA0B49980CD5413B8C852A7349F5FEE0859
jsQR.LICENSE.txt   its licence text (https://cdn.jsdelivr.net/npm/jsqr@1.4.0/LICENSE)

SprayWall makes its own QR codes (site/src/domain/qr.js); the reader above is the only outside code in the app.
