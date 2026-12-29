package app.holovault.personal;

import android.content.*;
import android.database.*;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import java.io.*;

public class Photo extends ContentProvider {

  static final Uri URI = Uri.parse(
    "content://app.holovault.personal.camera/capture.jpg"
  );

  public boolean onCreate() {
    return true;
  }

  public String getType(Uri u) {
    return "image/jpeg";
  }

  public ParcelFileDescriptor openFile(
    Uri u,
    String mode
  ) throws FileNotFoundException {
    if (!URI.equals(u)) throw new FileNotFoundException();
    return ParcelFileDescriptor.open(
      new File(getContext().getCacheDir(), "capture.jpg"),
      ParcelFileDescriptor.parseMode(mode)
    );
  }

  public Cursor query(Uri u, String[] cols, String a, String[] b, String c) {
    MatrixCursor r = new MatrixCursor(new String[] {
      "_display_name",
      "_size",
    });
    r.addRow(new Object[] {
      "capture.jpg",
      new File(getContext().getCacheDir(), "capture.jpg").length(),
    });
    return r;
  }

  public Uri insert(Uri u, ContentValues c) {
    return null;
  }

  public int delete(Uri u, String s, String[] a) {
    return 0;
  }

  public int update(Uri u, ContentValues c, String s, String[] a) {
    return 0;
  }
}
