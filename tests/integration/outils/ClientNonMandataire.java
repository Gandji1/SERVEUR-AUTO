import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * E-32 et ADM-04 (tests/integration/verrouillage.test.ts) — client lancé DANS le réseau de Keycloak, depuis une
 * adresse qui n'est PAS un mandataire de confiance : chaque tentative annonce une adresse X-Forwarded-For
 * différente. Usage : java ClientNonMandataire.java <base> <realm> <client> <retour> <login> <n>.
 * Affiche une ligne par tentative : connecte, refuse ou temporise.
 */
public class ClientNonMandataire {
  public static void main(String[] a) throws Exception {
    String base = a[0], realm = a[1], client = a[2], retour = a[3], login = a[4];
    int n = Integer.parseInt(a[5]);
    HttpClient h = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
    for (int i = 1; i <= n; i++) {
      String xff = "198.51.100." + i;
      String auth = base + "/realms/" + realm + "/protocol/openid-connect/auth?client_id=" + client
          + "&response_type=code&scope=openid&redirect_uri=" + URLEncoder.encode(retour, StandardCharsets.UTF_8);
      HttpResponse<String> page = h.send(HttpRequest.newBuilder(URI.create(auth)).header("X-Forwarded-For", xff).build(),
          HttpResponse.BodyHandlers.ofString());
      StringBuilder cookies = new StringBuilder();
      for (String c : page.headers().allValues("set-cookie")) cookies.append(c.split(";")[0]).append("; ");
      Matcher m = Pattern.compile("<form[^>]*id=\"kc-form-login\"[^>]*action=\"([^\"]+)\"").matcher(page.body());
      if (!m.find()) throw new IllegalStateException("formulaire introuvable " + page.statusCode());
      String action = m.group(1).replace("&amp;", "&");
      String corps = "username=" + URLEncoder.encode(login, StandardCharsets.UTF_8) + "&password=mauvais&credentialId=";
      HttpResponse<String> r = h.send(HttpRequest.newBuilder(URI.create(action))
          .header("X-Forwarded-For", xff).header("Cookie", cookies.toString())
          .header("Content-Type", "application/x-www-form-urlencoded")
          .POST(HttpRequest.BodyPublishers.ofString(corps)).build(), HttpResponse.BodyHandlers.ofString());
      String loc = r.headers().firstValue("location").orElse("");
      System.out.println(r.statusCode() == 302 && loc.startsWith(retour) ? "connecte"
          : r.body().matches("(?s).*(Too many attempts|Trop de tentatives).*") ? "temporise" : "refuse");
    }
  }
}
