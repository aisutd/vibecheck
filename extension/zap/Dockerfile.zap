FROM ghcr.io/zaproxy/zaproxy:stable

RUN /zap/zap-x.sh -cmd -addonupdate -addoninstall pscanrulesBeta
