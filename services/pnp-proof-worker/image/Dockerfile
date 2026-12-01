ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER 0:0
COPY repo/ /opt/pnp/repo/
COPY toolchain/ /opt/pnp/toolchain/
COPY runtime.py lake_locked.py check.sh prewarm.py /opt/pnp/
COPY pnp_worker/ /opt/pnp/pnp_worker/
RUN test -x /usr/bin/python3 && test -x /usr/bin/node && test -x /usr/bin/git && test -x /usr/bin/setpriv && test -x /usr/bin/timeout \
    && mkdir -p /work /input /output \
    && chmod 0755 /opt/pnp/lake_locked.py /opt/pnp/check.sh \
    && /usr/bin/python3 /opt/pnp/prewarm.py \
    && /usr/bin/python3 /opt/pnp/runtime.py probe >/opt/pnp/probe.json
WORKDIR /work
ENTRYPOINT ["/opt/pnp/check.sh"]
