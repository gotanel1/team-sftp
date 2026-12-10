# ProFTPD แบบเดียวกับเซิร์ฟเวอร์จริงของทีม (Plesk): FTPS แบบ explicit (AUTH TLS), MLSD/MDTM/MFMT, rename ทับไฟล์ได้
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends proftpd-core proftpd-mod-crypto openssl \
 && rm -rf /var/lib/apt/lists/* \
 && openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=team-sftp-ftp-test \
      -keyout /etc/proftpd/test.key -out /etc/proftpd/test.crt \
 && useradd -m -s /bin/false tester && echo 'tester:secret' | chpasswd \
 && mkdir /home/tester/upload && chown tester:tester /home/tester/upload
COPY proftpd.conf /etc/proftpd/proftpd.conf
EXPOSE 21 30000-30009
CMD ["proftpd", "--nodaemon"]
