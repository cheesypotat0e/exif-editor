/** EXIF/TIFF tag numbers and JPEG markers shared by the format modules. */
// EXIF tag numbers we care about
export const TAGS = {
  Make: 0x010f,
  Model: 0x0110,
  DateTime: 0x0132, // Image IFD
  ModifyDate: 0x0132, // alias for Image DateTime in many EXIF tools
  Software: 0x0131, // Software / Program Name tag
  HostComputer: 0x013c,
  ExifIFDPointer: 0x8769, // pointer from 0th to Exif
  GPSInfoIFDPointer: 0x8825, // pointer from 0th to GPS
  GPSLatitudeRef: 0x0001,
  GPSLatitude: 0x0002,
  GPSLongitudeRef: 0x0003,
  GPSLongitude: 0x0004,
  GPSAltitudeRef: 0x0005,
  GPSAltitude: 0x0006,
  ExifImageWidth: 0xa002,
  ExifImageHeight: 0xa003,
  Orientation: 0x0112,
  FocalLengthIn35mmFilm: 0xa405,
  LensSpecification: 0xa432,
  LensMake: 0xa433,
  LensModel: 0xa434,
  DateTimeOriginal: 0x9003, // Exif
  CreateDate: 0x9004, // alias for DateTimeDigitized
  DateTimeDigitized: 0x9004, // Exif
  OffsetTime: 0x9010,
  OffsetTimeOriginal: 0x9011,
  OffsetTimeDigitized: 0x9012,
  SubSecTime: 0x9290,
  SubSecTimeOriginal: 0x9291,
  SubSecTimeDigitized: 0x9292,
  GPSDateStamp: 0x001d, // GPSDateStamp
  GPSTimeStamp: 0x0007, // GPSTimeStamp

  END_OF_IMAGE: 0xffd9,
  VALID_MARKER_PREFIX: 0xff00,
  APP0: 0xffe0,
  APP1_MARKER: 0xffe1,
  APP2_MARKER: 0xffe2,
  APP13_MARKER: 0xffed,
  START_OF_SCAN: 0xffda,
  EXIF_HEADER: 0x45786966,
  LITTLE_ENDIAN: 0x4949,
  BIG_ENDIAN: 0x4d4d,
  JPEG_START: 0xffd8, // JPEG start
};
